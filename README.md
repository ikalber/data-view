# Data View

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

![Editor SQL con resultados](docs/screenshots/sql-editor.png)

<p align="center">
  <img src="docs/screenshots/table-view.png" alt="Vista de tabla con grilla editable" width="48%" />
  <img src="docs/screenshots/schema-diagram.png" alt="Diagrama del schema" width="48%" />
</p>

Visor de bases de datos al estilo Beekeeper Studio. Un solo monorepo, dos targets:

- **`apps/web`** — Next.js 15 + Auth.js. Pensado para hostear en un dominio. Login multiusuario; cada usuario ve solo sus propias conexiones, con contraseñas cifradas en reposo (AES-256-GCM).
- **`apps/desktop`** — Tauri v2 + Rust. Genera un `.msi` / `.exe` para Windows (también `.dmg` para macOS y `.deb`/`.AppImage` para Linux). Login opcional; las conexiones se guardan en el directorio de configuración del usuario.

Ambas comparten:
- **`packages/core`** — tipos TS, interfaz `Transport`, helpers SQL (`generateSelectSql` / `generateInsertSql` / `generateUpdateSql` / `generateDeleteSql` / `generateFullTableDDL`, `renderForeignKeyClause`, `quoteIdent` por dialecto).
- **`packages/ui`** — componentes React: lista de conexiones, sidebar con tree, editor SQL con CodeMirror, grilla editable, modales (Create database/table, Cell viewer, Confirm dialog, Context menu), `AppShell` que orquesta todo.

Bases de datos soportadas en esta versión: **PostgreSQL · MySQL/MariaDB · SQL Server**.

---

## Features

### Editor SQL
- **CodeMirror 6** con syntax highlighting por dialecto (`PostgreSQL` / `MySQL` / `MSSQL` / `StandardSQL`).
- **Autocomplete** de keywords + nombres de schemas/databases + tablas del database activo (fetch lazy).
- **Run selection** — si hay texto seleccionado, `Ctrl/Cmd+Enter` ejecuta solo eso; si no, el buffer entero.
- **Format SQL** con [`sql-formatter`](https://github.com/sql-formatter-org/sql-formatter) (keywords upper, indent 2, dialecto por driver).
- **EXPLAIN** — prefija `EXPLAIN ` automáticamente (`SET SHOWPLAN_TEXT ON` en SQL Server) y muestra el plan en la grilla.
- Hotkeys: `Ctrl/Cmd+Enter` = Run, `Ctrl/Cmd+S` = Guardar archivo.
- Multi-cursor, fold gutter, búsqueda nativa (`Ctrl+F`), bracket matching, history (undo/redo).
- Theme dark/light sincronizado con el `ThemeProvider`.

### Temas
- **Minimal** y **Hacker**, cada uno con sus variantes de color.
- **Custom** — temas propios a partir de cualquiera de los anteriores: tipografías, tamaño de la interfaz y de SQL/datos, redondeo y todos los colores, con vista previa en vivo. Se guardan en el dispositivo (`localStorage`).

### Browser de schemas y tablas
- Vista por **schema activo** o **árbol** completo del connection.
- Vista **global** que muestra todos los connections con sus schemas/tablas anidadas.
- **Búsqueda dentro del tree** — input que filtra schemas y tablas en los schemas ya cargados.
- **Clic derecho** sobre tablas y schemas abre un menú contextual:
  - Tabla: Abrir · Generar CREATE TABLE / SELECT / INSERT / UPDATE / DELETE · TRUNCATE · DROP
  - Schema/database: Abrir · Nueva query · Crear tabla acá · Exportar + las acciones de administración de abajo

### DDL completo
- **Administración de bases de datos** — clic derecho en el sidebar o en Overview (o botones `⋯` / *Administrar*). Cada acción muestra el SQL antes de ejecutarlo:
  - **Crear** database (owner/encoding/template en Postgres, collation en SQL Server, charset/collation en MySQL) y schema.
  - **Configurar** — owner, límite de conexiones y comentario (Postgres); charset y collation (MySQL); owner, collation, recovery model, compatibilidad y solo lectura (SQL Server).
  - **Renombrar** — databases y schemas en Postgres, databases en SQL Server (MySQL no lo soporta).
  - **Mantenimiento** — actualizar estadísticas (`ANALYZE` / `UPDATE STATISTICS`) y optimizar (`VACUUM` / `OPTIMIZE TABLE` / `REBUILD`).
  - **Vaciar** o **eliminar todas las tablas**, y **eliminar** la database/schema.
  - Vaciar y eliminar tablas se cancelan si otra sesión las tiene bloqueadas más de 30 segundos.
- **Crear tabla** con editor visual:
  - Selector de tipos por driver (`serial`, `INT AUTO_INCREMENT`, `nvarchar(n)`, `decimal(p,s)`…) con inputs para parámetros (length, precision, scale).
  - Soporte de **ENUM** con editor de chips — en MySQL emite `ENUM(...)`, en Postgres/MSSQL convierte a `CHECK (col IN (...))`.
  - Sección avanzada para **foreign keys** (multi-columna, `ON UPDATE`/`ON DELETE`) e **índices** (UNIQUE opcional).
- **ALTER TABLE** desde la pestaña *Structure* — agregar/borrar/renombrar columnas, cambiar tipos, defaults, NULL/NOT NULL.
- **Gestión de índices** desde la pestaña *Indexes* — crear (UNIQUE opcional) y borrar con confirmación.
- **DROP table** y **TRUNCATE** con `ConfirmDialog` typed-name guard y toggle `CASCADE` (solo en Postgres).
- **Generar DDL completo**: `CREATE TABLE` + `CREATE INDEX` + `ALTER TABLE ADD CONSTRAINT FK` listo para pegar en otro entorno.

### Edición de datos
- **Grilla editable** con doble-clic en celda, navegación con flechas/Ctrl+Flecha, paste de matrices tabuladas. Los textos largos (`text`, `json`, `varchar(max)`…) se editan en un área de varias líneas.
- **Insertar filas** en blanco con `+ Agregar fila` y `Ctrl+S` para guardar.
- **Cell viewer modal** (clic derecho en la grilla / doble-clic en results) — JSON pretty-print con tabs JSON/Texto crudo, info de blobs, copy al clipboard.
- **Filtrar resultados** — input en el header de `ResultsTable` que filtra filas client-side.

### Archivos y workspace
- Tabs estilo VS Code: preview (single-click) vs pinned (double-click), reordenar, **grupos** colapsables con nombre.
- **Saved SQL files** por connection — guardar, abrir, borrar.
- **Abrir `.sql` del disco** — en desktop usa el dialog de Tauri + lectura UTF-8 (límite 16 MB); en web cae a `<input type="file">`.
- **Export** a CSV / JSON / SQL desde cualquier resultado o tabla completa.
- **Export database** — dump multi-schema a un único `.sql`.

### Conexiones y workspace
- **Túnel SSH** — para llegar a bases en redes privadas a través de un servidor intermedio (bastión), con contraseña o clave privada (con o sin passphrase). La huella del servidor se confirma la primera vez y, si cambia, la conexión se rechaza. En la web el túnel sale desde el servidor donde corre la app, no desde el navegador.
- **SSL** con verificación opcional del certificado, también contra una **CA propia** (de tu empresa, Amazon RDS…). En el escritorio, SQL Server admite hasta 10 certificados por archivo.
- Al renombrar o eliminar una base desde la app, se actualizan todas las conexiones guardadas que apuntan a ella.
- Multi-conexión con **carpetas** y **tags** (con colores) para organizar.
- Tags `system` (Test/Producción) seedeados automáticamente.
- Modo `globalTreeView` para navegar todos los connections desde el sidebar.
- En la web cada usuario solo ve sus propias conexiones.

---

## Estructura

```
data-view/
├── apps/
│   ├── web/            # Next.js 15 + Auth.js + drivers TS (pg, mysql2, mssql)
│   └── desktop/        # Tauri v2 + Rust (tokio-postgres, mysql_async, tiberius)
├── packages/
│   ├── core/           # Tipos TS + interfaz Transport
│   └── ui/             # Componentes React compartidos
├── pnpm-workspace.yaml
└── tsconfig.base.json
```

## Cómo encajan las dos versiones

```
┌──────────────────────────┐    ┌──────────────────────────┐
│   apps/web (Next.js)     │    │  apps/desktop (Tauri)    │
│                          │    │                          │
│   AppShell ◀── @data-view/ui  ──▶  AppShell              │
│       │                  │    │       │                  │
│   WebTransport           │    │   TauriTransport         │
│   fetch('/api/...')      │    │   invoke('...')          │
│       │                  │    │       │                  │
│   Next.js route handlers │    │   Tauri commands (Rust)  │
│   pg / mysql2 / mssql    │    │   tokio-postgres /       │
│   Auth.js + SQLite users │    │   mysql_async / tiberius │
└──────────────────────────┘    └──────────────────────────┘
```

La UI es la misma. Lo único que cambia es el `Transport` que se inyecta.

---

## Requisitos

- **Node 20+** y **pnpm 11+** (`npm i -g pnpm`)
- Para compilar el desktop: **Rust 1.77+** (`rustup`) y las dependencias de Tauri:
  - **Windows**: WebView2 (incluido en Windows 11). Para compilar desde Linux usá `cargo-xwin` o construí en CI con `windows-latest`.
  - **Linux** (dev local): `libwebkit2gtk-4.1-dev libgtk-3-dev libsoup-3.0-dev libjavascriptcoregtk-4.1-dev`
  - **macOS**: Xcode Command Line Tools.

Documentación oficial de prerequisitos: <https://v2.tauri.app/start/prerequisites/>

## Setup

```bash
pnpm install
```

---

## Versión web

```bash
cp apps/web/.env.example apps/web/.env.local
# Generá los dos secrets:
echo "AUTH_SECRET=$(openssl rand -base64 32)" >> apps/web/.env.local
echo "DATA_VIEW_MASTER_KEY=$(openssl rand -base64 32)" >> apps/web/.env.local

pnpm dev:web
# → http://localhost:3000
```

Primer usuario: clic en "Registrarme". Después podés deshabilitar el alta seteando
`ALLOW_SIGNUP=false`.

### Persistencia

- Usuarios y conexiones viven en SQLite local (`apps/web/data/local.db` por default).
- Las contraseñas de las DBs se cifran con AES-256-GCM usando `DATA_VIEW_MASTER_KEY`.
- Cada usuario solo ve sus propias conexiones; las queries van a la base destino con la cuenta de cada usuario.

### Deploy

Cualquier host de Next.js sirve (Vercel, Render, Railway, fly.io, VPS). Tené en cuenta:

- `better-sqlite3` es nativo. Si tu host no permite módulos nativos, reemplazá por Postgres como store usando los mismos repos.
- `AUTH_SECRET` y `DATA_VIEW_MASTER_KEY` son **obligatorios** en prod. Si rotás la master key, las contraseñas guardadas dejan de poder descifrarse.
- Fuera de Vercel, seteá también `AUTH_URL=https://tu-dominio` (o `AUTH_TRUST_HOST=true` si corre detrás de un reverse proxy). Sin eso, Auth.js rechaza todos los requests en producción con `UntrustedHost` y no se puede ingresar.

---

## Versión desktop

```bash
pnpm dev:desktop      # arranca Vite + abre la ventana Tauri
pnpm build:desktop    # genera bundles en apps/desktop/src-tauri/target/release/bundle/
```

### Generar el `.msi` / `.exe` para Windows

- **Desde Windows** (recomendado): instalá Rust + Visual Studio Build Tools + WebView2 y corré `pnpm build:desktop`. El instalador queda en `apps/desktop/src-tauri/target/release/bundle/msi/` y `bundle/nsis/`.
- **Desde Linux/macOS** (cross-compile): instalá `cargo-xwin` (`cargo install cargo-xwin`) y agregá un target Rust para Windows (`rustup target add x86_64-pc-windows-msvc`); después `pnpm tauri build --target x86_64-pc-windows-msvc`.
- **Vía GitHub Actions**: usá la matriz oficial de Tauri (workflow ejemplo en <https://v2.tauri.app/distribute/pipelines/github/>).

### Persistencia

- Las conexiones se guardan en JSON dentro de `%APPDATA%/data-view/connections.json` (Windows), `~/Library/Application Support/data-view/` (macOS) o `~/.config/data-view/` (Linux).
- Las contraseñas se cifran con AES-256-GCM usando una clave derivada por Argon2id de un secreto local (rotable a futuro vía master password — el módulo `crypto.rs` está listo para extender).

### Login opcional

Esta versión todavía no fuerza login local. Si más adelante querés agregar un master password para desbloquear el archivo, el módulo `crypto.rs` ya tiene la base; alcanza con cambiar la fuente del secreto por una passphrase ingresada al inicio.

---

## Comandos útiles

```bash
pnpm typecheck         # tsc --noEmit en todos los paquetes
pnpm dev:web           # Next.js en modo dev
pnpm dev:desktop       # Vite (sin Tauri); para abrir la ventana usá pnpm tauri:dev
pnpm --filter @data-view/desktop tauri:dev     # arranca también el binario Rust
pnpm build:web
pnpm build:desktop
```

## Tests

```bash
pnpm test                 # vitest: core, UI (lógica pura), repos y API web
cd apps/desktop/src-tauri && cargo test --lib   # backend Rust
```

Los tests de integración contra bases reales (drivers web, SQL generado por la UI y backend Rust) se saltean solos si no están las variables de entorno. Para correrlos, levantá las tres bases con Docker:

```bash
docker run -d --name dv-test-pg    -e POSTGRES_PASSWORD=test -p 127.0.0.1:15432:5432 postgres:16-alpine
docker run -d --name dv-test-mysql -e MYSQL_ROOT_PASSWORD=test -p 127.0.0.1:13306:3306 mysql:8.0
docker run -d --name dv-test-mssql -e ACCEPT_EULA=Y -e MSSQL_SA_PASSWORD='Test_Passw0rd!' \
  -p 127.0.0.1:11433:1433 mcr.microsoft.com/mssql/server:2022-latest

export DV_TEST_PG_URL=postgres://postgres:test@127.0.0.1:15432/postgres
export DV_TEST_MYSQL_URL=mysql://root:test@127.0.0.1:13306/mysql
export DV_TEST_MSSQL_URL='mssql://sa:Test_Passw0rd!@127.0.0.1:11433/master'
pnpm test && (cd apps/desktop/src-tauri && cargo test --lib)
```

El túnel SSH se prueba en la web contra un servidor que levanta el propio test. Para probarlo también contra uno real (y en el backend Rust), o la verificación con una CA propia:

| Variable | Qué es |
|---|---|
| `DV_TEST_SSH_URL` | `ssh://usuario:clave@host:puerto`, con reenvío TCP habilitado |
| `DV_TEST_SSH_PAM_URL` | Igual, pero que solo acepte `keyboard-interactive` (opcional, solo Rust) |
| `DV_TEST_SSH_KEY`, `DV_TEST_SSH_KEY_PASSPHRASE` | Archivo de clave privada y su passphrase (opcional, solo Rust) |
| `DV_TEST_SSH_{PG,MYSQL,MSSQL}_URL` | Las bases, con la dirección que ve el servidor SSH |
| `DV_TEST_CA`, `DV_TEST_CA_BUNDLE` | PEM de la CA que firmó sus certificados, y un PEM con varias CA que la incluya |
| `DV_TEST_CA_{PG,MYSQL,MSSQL}_URL` | Las bases sin túnel, en `127.0.0.1` y `127.0.0.2`. El certificado vale para `localhost` y `127.0.0.1` |

Los tests crean sus objetos con prefijo `dvt_` y los borran al terminar.

---

## Roadmap

### Próximo (alta prioridad)

- [ ] **Master password** opcional para el desktop. El módulo `crypto.rs` (AES-256-GCM + Argon2id) ya está preparado — falta la UI de unlock al startup.

### Editor / UX

- [ ] **Multi-statement** — split por `;` (respetando strings/comments) con tabs de resultados por sentencia.
- [ ] **Query parameters** (`:foo` / `$1`) con panel lateral de valores.
- [ ] **Visual EXPLAIN** — parsear el plan de Postgres y renderizarlo como árbol con costos.
- [ ] **Command palette** (`Cmd+K`) — saltar a conexión / tabla / archivo / acción.
- [ ] **Snippets** con placeholders preguntables al abrir.

### DDL avanzado

- [ ] **FKs y índices en `StructureEditor`** (hoy se manejan al crear; falta agregarlos sobre tablas existentes desde la UI — vía SQL editor sí funciona).
- [ ] **Diff de schema** entre dos conexiones → genera el script `ALTER`.
- [ ] Browser de **Views / Materialized Views / Stored Procedures / Triggers / Functions**.

### Datos

- [ ] **Import CSV/JSON** → tabla nueva o existente (cierra el roundtrip con `Export database`).
- [ ] **Restore** — botón explícito para correr un `.sql` de backup (hoy se hace con `Abrir .sql` + `Run`).

### Auth y web

- [ ] OAuth (Google/GitHub) para la web.
- [ ] Roles/permisos: ver grants, hacer `GRANT/REVOKE` con UI.
