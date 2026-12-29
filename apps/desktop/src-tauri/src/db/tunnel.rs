//! SSH tunnels: a listener on 127.0.0.1 that forwards to the database through
//! an SSH server, like `ssh -L`. Each operation opens its own database
//! connection, so tunnels are kept for a while instead of repeating the SSH
//! handshake every time. Mirrors apps/web/src/server/db/ssh-tunnel.ts.

use crate::error::{AppError, AppResult};
use crate::model::{ResolvedConnection, SshSecrets};
use once_cell::sync::Lazy;
use parking_lot::Mutex;
use russh::client::{self, AuthResult, Handle, KeyboardInteractiveAuthResponse};
use russh::keys::{decode_secret_key, HashAlg, PrivateKeyWithHashAlg, PublicKeyOrCertificate};
use russh::{Disconnect, MethodKind};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::net::{TcpListener, TcpStream};

const IDLE: Duration = Duration::from_secs(60);
const CONNECT: Duration = Duration::from_secs(15);

/// Where the driver has to connect. The certificate is still checked against
/// the connection's own host.
pub struct Endpoint {
    pub host: String,
    pub port: u16,
    tunnel: Option<Arc<Tunnel>>,
}

impl Endpoint {
    pub fn is_tunneled(&self) -> bool {
        self.tunnel.is_some()
    }

    /// The driver only sees a dropped connection; the SSH server said why.
    pub fn explain(&self, e: AppError) -> AppError {
        match self
            .tunnel
            .as_ref()
            .and_then(|t| t.state.lock().error.take())
        {
            Some(message) => AppError::msg(message),
            None => e,
        }
    }
}

/// The database itself, or the local end of its tunnel (opened if needed).
pub async fn endpoint(c: &ResolvedConnection) -> AppResult<Endpoint> {
    if !c.uses_ssh() {
        return Ok(Endpoint {
            host: c.host.clone(),
            port: c.port,
            tunnel: None,
        });
    }
    let tunnel = acquire(c).await?;
    Ok(Endpoint {
        host: "127.0.0.1".into(),
        port: tunnel.port,
        tunnel: Some(tunnel),
    })
}

struct Tunnel {
    port: u16,
    session: Handle<HostKeyCheck>,
    state: Mutex<State>,
}

struct State {
    last_used: Instant,
    active: usize,
    closed: bool,
    /// Why the SSH server couldn't reach the database.
    error: Option<String>,
}

impl Tunnel {
    /// Claim it for a new connection; false if it's no longer usable.
    fn touch(&self) -> bool {
        let mut s = self.state.lock();
        if s.closed || self.session.is_closed() {
            return false;
        }
        s.last_used = Instant::now();
        s.error = None;
        true
    }

    fn close_if_idle(&self) -> bool {
        let mut s = self.state.lock();
        if self.session.is_closed() || (s.active == 0 && s.last_used.elapsed() > IDLE) {
            s.closed = true;
        }
        s.closed
    }
}

type Slot = Arc<tokio::sync::Mutex<Option<Arc<Tunnel>>>>;
static TUNNELS: Lazy<Mutex<HashMap<String, Slot>>> = Lazy::new(Default::default);

/// Every setting and secret takes part, so changing any of them (or the
/// accepted fingerprint) never reuses a tunnel opened with the old ones.
fn tunnel_key(c: &ResolvedConnection) -> String {
    let opt = |k: &str| c.options.get(k);
    format!(
        "{:?}",
        (
            opt("sshHost"),
            opt("sshPort"),
            opt("sshUser"),
            opt("sshAuth"),
            opt("sshHostKey"),
            &c.ssh_secrets,
            &c.host,
            c.port,
        )
    )
}

async fn acquire(c: &ResolvedConnection) -> AppResult<Arc<Tunnel>> {
    let key = tunnel_key(c);
    let slot = TUNNELS.lock().entry(key.clone()).or_default().clone();
    // Held while connecting, so simultaneous requests share one handshake.
    let mut current = slot.lock().await;
    if let Some(t) = current.as_ref().filter(|t| t.touch()) {
        return Ok(t.clone());
    }
    *current = None;
    let opened = match tokio::time::timeout(CONNECT, open(c)).await {
        Ok(result) => result,
        Err(_) => Err(AppError::msg(
            "Túnel SSH: el servidor no respondió a tiempo.",
        )),
    };
    let (tunnel, listener) = match opened {
        Ok(t) => t,
        Err(e) => {
            TUNNELS.lock().remove(&key);
            return Err(e);
        }
    };
    let task = serve(tunnel.clone(), listener, c.host.clone(), c.port);
    let slot_of_task = slot.clone();
    tokio::spawn(async move {
        task.await;
        let mut map = TUNNELS.lock();
        if map.get(&key).is_some_and(|s| Arc::ptr_eq(s, &slot_of_task)) {
            // Someone may be reopening it right now: leave the slot to them.
            if let Ok(mut current) = slot_of_task.try_lock() {
                if current.as_ref().is_some_and(|t| t.state.lock().closed) {
                    *current = None;
                    map.remove(&key);
                }
            }
        }
    });
    *current = Some(tunnel.clone());
    Ok(tunnel)
}

async fn open(c: &ResolvedConnection) -> AppResult<(Arc<Tunnel>, TcpListener)> {
    let session = connect_ssh(c).await?;
    // Loopback only: nobody else on the network can use the tunnel.
    let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
    let tunnel = Arc::new(Tunnel {
        port: listener.local_addr()?.port(),
        session,
        state: Mutex::new(State {
            last_used: Instant::now(),
            active: 0,
            closed: false,
            error: None,
        }),
    });
    Ok((tunnel, listener))
}

/// Accept and forward until the tunnel is idle or the SSH server goes away.
async fn serve(tunnel: Arc<Tunnel>, listener: TcpListener, host: String, port: u16) {
    let mut check = tokio::time::interval(Duration::from_secs(5));
    loop {
        tokio::select! {
            accepted = listener.accept() => {
                let Ok((socket, _)) = accepted else { continue };
                tunnel.state.lock().active += 1;
                let (tunnel, host) = (tunnel.clone(), host.clone());
                tokio::spawn(async move {
                    forward(&tunnel, socket, &host, port).await;
                    let mut s = tunnel.state.lock();
                    s.active -= 1;
                    s.last_used = Instant::now();
                });
            }
            _ = check.tick() => {
                if tunnel.close_if_idle() {
                    break;
                }
            }
        }
    }
    let _ = tunnel
        .session
        .disconnect(Disconnect::ByApplication, "", "")
        .await;
}

async fn forward(tunnel: &Tunnel, mut socket: TcpStream, host: &str, port: u16) {
    let origin = socket.peer_addr().map(|a| a.port()).unwrap_or(0);
    let _ = socket.set_nodelay(true);
    match tunnel
        .session
        .channel_open_direct_tcpip(host, port.into(), "127.0.0.1", origin.into())
        .await
    {
        Ok(channel) => {
            let _ = tokio::io::copy_bidirectional(&mut socket, &mut channel.into_stream()).await;
        }
        // Recorded before the socket is dropped, so the reason is known by the
        // time the driver notices.
        Err(e) => {
            tunnel.state.lock().error = Some(format!(
                "El servidor SSH no pudo llegar a {host}:{port}: {e}"
            ));
        }
    }
}

/// Accepts only the fingerprint the user confirmed. Runs before anything
/// secret is sent.
struct HostKeyCheck {
    accepted: Option<String>,
    rejected: Arc<Mutex<Option<String>>>,
}

impl client::Handler for HostKeyCheck {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        key: &PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        let fingerprint = match key {
            PublicKeyOrCertificate::PublicKey { key, .. } => key.fingerprint(HashAlg::Sha256),
            PublicKeyOrCertificate::Certificate(cert) => {
                cert.public_key().fingerprint(HashAlg::Sha256)
            }
        }
        .to_string();
        if self.accepted.as_deref() == Some(fingerprint.as_str()) {
            return Ok(true);
        }
        *self.rejected.lock() = Some(fingerprint);
        Ok(false)
    }
}

async fn connect_ssh(c: &ResolvedConnection) -> AppResult<Handle<HostKeyCheck>> {
    let opt = |k: &str| c.options.get(k).map(String::as_str).unwrap_or("").trim();
    let host = opt("sshHost");
    let user = opt("sshUser");
    if host.is_empty() || user.is_empty() {
        return Err(AppError::msg("Falta el host o el usuario del túnel SSH."));
    }
    let port: u16 = match opt("sshPort") {
        "" => 22,
        p => p
            .parse()
            .map_err(|_| AppError::msg("El puerto SSH no es válido."))?,
    };
    // Read the key first: a wrong passphrase doesn't need the network.
    let key = if opt("sshAuth") == "key" {
        Some(private_key(&c.ssh_secrets)?)
    } else {
        None
    };

    let accepted = c.options.get("sshHostKey").cloned();
    let changed = accepted.is_some();
    let rejected = Arc::new(Mutex::new(None));
    let mut config = client::Config::default();
    config.keepalive_interval = Some(Duration::from_secs(15));
    config.nodelay = true;
    let check = HostKeyCheck {
        accepted,
        rejected: rejected.clone(),
    };
    let connected = client::connect(Arc::new(config), (host, port), check).await;
    if let Some(fingerprint) = rejected.lock().take() {
        return Err(AppError::SshHostKey {
            fingerprint,
            changed,
        });
    }
    let mut session = connected.map_err(ssh_error)?;

    let ok = match key {
        Some(key) => {
            let hash = session
                .best_supported_rsa_hash()
                .await
                .map_err(ssh_error)?
                .flatten();
            session
                .authenticate_publickey(user, PrivateKeyWithHashAlg::new(Arc::new(key), hash))
                .await
                .map_err(ssh_error)?
                .success()
        }
        None => {
            let password = c.ssh_secrets.password.as_deref().unwrap_or("");
            match session
                .authenticate_password(user, password)
                .await
                .map_err(ssh_error)?
            {
                AuthResult::Success => true,
                // Servers with PAM often offer the password only this way.
                AuthResult::Failure {
                    remaining_methods, ..
                } if remaining_methods.contains(&MethodKind::KeyboardInteractive) => {
                    keyboard_interactive(&mut session, user, password)
                        .await
                        .map_err(ssh_error)?
                }
                AuthResult::Failure { .. } => false,
            }
        }
    };
    if !ok {
        return Err(AppError::msg(
            "El servidor SSH rechazó el usuario, la contraseña o la clave.",
        ));
    }
    Ok(session)
}

async fn keyboard_interactive(
    session: &mut Handle<HostKeyCheck>,
    user: &str,
    password: &str,
) -> Result<bool, russh::Error> {
    let mut reply = session
        .authenticate_keyboard_interactive_start(user, None)
        .await?;
    // A server may ask several times (some send an empty last round).
    for _ in 0..5 {
        match reply {
            KeyboardInteractiveAuthResponse::Success => return Ok(true),
            KeyboardInteractiveAuthResponse::Failure { .. } => return Ok(false),
            KeyboardInteractiveAuthResponse::InfoRequest { prompts, .. } => {
                let answers = prompts
                    .iter()
                    .map(|p| {
                        if p.echo {
                            String::new()
                        } else {
                            password.to_string()
                        }
                    })
                    .collect();
                reply = session
                    .authenticate_keyboard_interactive_respond(answers)
                    .await?;
            }
        }
    }
    Ok(false)
}

fn private_key(secrets: &SshSecrets) -> AppResult<russh::keys::PrivateKey> {
    let pem = secrets.private_key.as_deref().unwrap_or("");
    if pem.trim().is_empty() {
        return Err(AppError::msg("Falta la clave privada del túnel SSH."));
    }
    let passphrase = secrets.passphrase.as_deref().filter(|p| !p.is_empty());
    decode_secret_key(pem, passphrase).map_err(|e| {
        AppError::msg(format!(
            "No se pudo abrir la clave privada SSH: revisá la clave y la passphrase ({e})."
        ))
    })
}

fn ssh_error(e: russh::Error) -> AppError {
    AppError::msg(format!("Túnel SSH: {e}"))
}
