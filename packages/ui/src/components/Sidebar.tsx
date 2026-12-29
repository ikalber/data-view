"use client";

import { fs } from "../font-scale";
import { useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import type {
  ConnectionConfig,
  DatabaseDriver,
  Folder,
  RelationInfo,
  SchemaInfo,
  Tag,
} from "@data-view/core";
import { useTransport } from "../transport-context";
import { useIsomorphicLayoutEffect } from "../use-isomorphic-layout-effect";
import { sidebarTarget, type AdminAction, type AdminTarget } from "../admin-sql";
import { buildDatabaseMenu } from "./database-menu";
import { ContextMenu, type ContextMenuItem } from "./ContextMenu";
import type { WorkspaceTab, WorkspaceTabKind } from "./workspace-tab";

type Mode = "select" | "tree";
const MODE_KEY = "dbview.tablesMode";

/** Preview tabs (VS Code-style): single-click in the sidebar opens an item
 * as a preview that will be replaced by the next preview open. Pass
 * `{ preview: false }` (or omit on a double-click handler) to open the item
 * pinned. */
interface OpenOpts {
  preview?: boolean;
}

interface Props {
  connectionId: string | null;
  driver: DatabaseDriver | null;
  activeTab: WorkspaceTab | null;
  activeSchema: string | null;
  onChangeSchema: (schema: string) => void;
  onSchemasLoaded: (schemas: SchemaInfo[]) => void;
  onOpenTable: (schema: string, name: string, opts?: OpenOpts) => void;
  onOpenDatabase: (schema: string, opts?: OpenOpts) => void;
  onOpenConnectionOverview: (opts?: OpenOpts) => void;
  onOpenSql: () => void;
  onOpenSchema: (opts?: OpenOpts) => void;
  onOpenHistory: (opts?: OpenOpts) => void;
  /** When true, replace the schema/tables UI with a cross-connection tree. */
  globalTreeView?: boolean;
  /** All known connections (used by the global tree). */
  connections?: ConnectionConfig[];
  /** All known folders (used by the global tree to group connections). */
  folders?: Folder[];
  /** All known tags (reserved for future surfacing in the global tree). */
  tags?: Tag[];
  /** Switch the active connection from the global tree. */
  onSelectConnection?: (id: string) => void;
  /** Open a table in a (potentially different) connection from the global tree. */
  onOpenTableInConnection?: (
    connectionId: string,
    schema: string,
    name: string,
    opts?: OpenOpts,
  ) => void;
  /** Open a database overview tab in a (potentially different) connection. */
  onOpenDatabaseInConnection?: (
    connectionId: string,
    schema: string,
    opts?: OpenOpts,
  ) => void;
  /** Open the "Create database/schema" modal for the active connection. */
  onCreateDatabase?: () => void;
  /** Open the "Create table" modal targeting the given schema (or the active
   * one if omitted). */
  onCreateTable?: (schema?: string | null) => void;
  /** Run an administration action (configure, rename, empty, drop…) on a
   * database/schema of the active connection; the parent shows the dialog. */
  onAdminAction?: (action: AdminAction, target: AdminTarget) => void;
  /** Open the "Create database" modal for the server of the active connection
   * (Postgres / SQL Server, where "+" creates schemas). */
  onCreateServerDatabase?: () => void;
  onExportDatabase?: (schema: string) => void;
  onNewQuery?: (schema: string) => void;
  /** Trigger DROP TABLE on the given schema.name. */
  onDropTable?: (schema: string, name: string) => void;
  /** Trigger TRUNCATE on the given table (parent handles confirmation). */
  onTruncateTable?: (schema: string, name: string) => void;
  /** Generate a SELECT/INSERT/UPDATE/DELETE skeleton, or the full CREATE
   * TABLE DDL, and seed it into the SQL editor. `connectionId` is the
   * connection the table belongs to (relevant in the global tree, where it
   * can differ from the active one when the callback was created). */
  onGenerateSql?: (
    schema: string,
    name: string,
    kind: "select" | "insert" | "update" | "delete" | "ddl",
    connectionId?: string,
  ) => void;
  /** Abre el formulario de edición para la conexión indicada. */
  onEditConnection?: (id: string) => void;
  /** Pide confirmación y elimina la conexión indicada. */
  onDeleteConnection?: (id: string) => void;
  /** Bumped by the parent after a create-schema/create-table action so the
   * sidebar refetches schemas and relations without losing local state. */
  refreshToken?: number;
  /** Version shown in the footer; hidden when omitted. */
  appVersion?: string;
}

interface NavItem {
  key: WorkspaceTabKind;
  label: string;
  icon: string;
  /** Single-click opens as preview; double-click opens pinned. */
  onClick: (opts?: OpenOpts) => void;
  /** When true, suppress the double-click → pin behavior. Used for the
   * "SQL Editor" nav button, whose semantics are "create a new file" rather
   * than "navigate to a singleton tab". */
  alwaysPinned?: boolean;
}

function readInitialMode(): Mode {
  if (typeof window === "undefined") return "select";
  try {
    const stored = window.localStorage.getItem(MODE_KEY);
    if (stored === "select" || stored === "tree") return stored;
  } catch {
    /* ignore */
  }
  return "select";
}

export function Sidebar({
  connectionId,
  driver,
  activeTab,
  activeSchema,
  onChangeSchema,
  onSchemasLoaded,
  onOpenTable,
  onOpenDatabase,
  onOpenConnectionOverview,
  onOpenSql,
  onOpenSchema,
  onOpenHistory,
  globalTreeView = false,
  connections = [],
  folders = [],
  onSelectConnection,
  onOpenTableInConnection,
  onOpenDatabaseInConnection,
  onCreateDatabase,
  onCreateTable,
  onAdminAction,
  onCreateServerDatabase,
  onExportDatabase,
  onNewQuery,
  onDropTable,
  onTruncateTable,
  onGenerateSql,
  onEditConnection,
  onDeleteConnection,
  refreshToken = 0,
  appVersion,
}: Props) {
  const transport = useTransport();
  const [schemas, setSchemas] = useState<SchemaInfo[]>([]);
  const [relations, setRelations] = useState<RelationInfo[]>([]);
  const [filter, setFilter] = useState("");
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerFilter, setPickerFilter] = useState("");
  const [loadingSchemas, setLoadingSchemas] = useState(false);
  const [loadingRelations, setLoadingRelations] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Starts at the default and is read from localStorage after mount: reading
  // it during the first render made the web's SSR markup differ from the
  // client's (hydration error whenever tree mode was saved).
  const [mode, setModeState] = useState<Mode>("select");
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [treeRelations, setTreeRelations] = useState<
    Record<string, RelationInfo[]>
  >({});
  const [loadingSchema, setLoadingSchema] = useState<string | null>(null);
  const [treeSearch, setTreeSearch] = useState("");
  const pickerRef = useRef<HTMLDivElement>(null);
  // Bumped whenever `treeRelations` is reset (connection switch / refresh) so
  // a slow listRelations started before the reset can't write the previous
  // connection's tables into the new cache (schema names like "public"
  // repeat across connections).
  const treeGenRef = useRef(0);

  // Right-click context menu state. `target` describes what was clicked so we
  // can build the appropriate item list at render time. `connectionId` se usa
  // en el árbol global para que las acciones (DROP, TRUNCATE, generar SQL,
  // crear tabla…) operen sobre la conexión correspondiente aunque no sea la
  // activa: switcheamos primero a esa conexión y disparamos la acción.
  type ContextTarget =
    | {
        kind: "table";
        schema: string;
        name: string;
        isSystem?: boolean;
        connectionId?: string;
      }
    | {
        kind: "schema";
        schema: string;
        isSystem: boolean;
        connectionId?: string;
      }
    | { kind: "connection"; id: string; name: string };
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    target: ContextTarget;
  } | null>(null);

  function openTableMenu(
    e: React.MouseEvent,
    schema: string,
    name: string,
    targetConnectionId?: string,
  ) {
    if (!onDropTable && !onTruncateTable && !onGenerateSql) return;
    e.preventDefault();
    setContextMenu({
      x: e.clientX,
      y: e.clientY,
      target: { kind: "table", schema, name, connectionId: targetConnectionId },
    });
  }

  function openSchemaMenu(
    e: React.MouseEvent,
    schemaName: string,
    isSystem: boolean,
    targetConnectionId?: string,
  ) {
    if (!onAdminAction) return;
    e.preventDefault();
    setContextMenu({
      x: e.clientX,
      y: e.clientY,
      target: {
        kind: "schema",
        schema: schemaName,
        isSystem,
        connectionId: targetConnectionId,
      },
    });
  }

  function openConnectionMenu(
    e: React.MouseEvent,
    id: string,
    name: string,
  ) {
    if (!onEditConnection && !onDeleteConnection) return;
    e.preventDefault();
    setContextMenu({
      x: e.clientX,
      y: e.clientY,
      target: { kind: "connection", id, name },
    });
  }

  function buildContextItems(target: ContextTarget): ContextMenuItem[] {
    // En el árbol global el target puede vivir en otra conexión. Antes de
    // disparar acciones que asumen la conexión activa (DROP/TRUNCATE/generar
    // SQL/crear tabla), nos aseguramos de switchear a esa conexión.
    const owner = target.kind === "connection" ? target.id : target.connectionId;
    const ensureActive =
      owner && owner !== connectionId
        ? (cb: () => void) => {
            onSelectConnection?.(owner);
            cb();
          }
        : (cb: () => void) => cb();

    if (target.kind === "connection") {
      const items: ContextMenuItem[] = [];
      if (onCreateServerDatabase) {
        items.push(
          {
            label: "Crear database…",
            onClick: () => ensureActive(onCreateServerDatabase),
          },
          { separator: true },
        );
      }
      if (onEditConnection) {
        items.push({
          label: "Editar conexión…",
          onClick: () => onEditConnection(target.id),
        });
      }
      if (onDeleteConnection) {
        if (items.length > 0) items.push({ separator: true });
        items.push({
          label: "Eliminar conexión…",
          destructive: true,
          onClick: () => onDeleteConnection(target.id),
        });
      }
      return items;
    }
    // Connection the clicked item belongs to (the global tree tags items with
    // it; the per-connection views use the active one).
    const targetConn = target.connectionId ?? connectionId ?? undefined;
    if (target.kind === "table") {
      const items: ContextMenuItem[] = [
        {
          label: "Abrir",
          onClick: () => {
            if (target.connectionId && onOpenTableInConnection) {
              onOpenTableInConnection(
                target.connectionId,
                target.schema,
                target.name,
              );
            } else {
              onOpenTable(target.schema, target.name);
            }
          },
        },
      ];
      if (onGenerateSql) {
        const generate =
          (kind: "select" | "insert" | "update" | "delete" | "ddl") => () =>
            ensureActive(() =>
              onGenerateSql(target.schema, target.name, kind, targetConn),
            );
        items.push(
          { separator: true },
          { label: "Generar CREATE TABLE", onClick: generate("ddl") },
          { label: "Generar SELECT", onClick: generate("select") },
          { label: "Generar INSERT", onClick: generate("insert") },
          { label: "Generar UPDATE", onClick: generate("update") },
          { label: "Generar DELETE", onClick: generate("delete") },
        );
      }
      if (onTruncateTable || onDropTable) {
        items.push({ separator: true });
        if (onTruncateTable) {
          items.push({
            label: "TRUNCATE table…",
            destructive: true,
            onClick: () =>
              ensureActive(() =>
                onTruncateTable(target.schema, target.name),
              ),
          });
        }
        if (onDropTable) {
          items.push({
            label: "DROP table…",
            destructive: true,
            onClick: () =>
              ensureActive(() => onDropTable(target.schema, target.name)),
          });
        }
      }
      return items;
    }
    // Schema / database
    const targetDriver = connections.find((c) => c.id === targetConn)?.driver ?? driver;
    if (!targetDriver || !onAdminAction) return [];
    const { schema } = target;
    // These land in the workspace of the connection, which has to be hydrated
    // first, so they're only offered on the active one.
    const isActiveConn = targetConn === connectionId;
    return buildDatabaseMenu(
      targetDriver,
      sidebarTarget(targetDriver, schema),
      target.isSystem,
      {
        onOpen: () => {
          if (target.connectionId && onOpenDatabaseInConnection) {
            onOpenDatabaseInConnection(target.connectionId, schema);
          } else {
            onOpenDatabase(schema);
          }
        },
        onNewQuery: isActiveConn && onNewQuery ? () => onNewQuery(schema) : undefined,
        onCreateTable: onCreateTable
          ? () => ensureActive(() => onCreateTable(schema))
          : undefined,
        onExport: onExportDatabase
          ? () => ensureActive(() => onExportDatabase(schema))
          : undefined,
        onAction: (action, t) => ensureActive(() => onAdminAction(action, t)),
      },
    );
  }

  // ── Global tree state (caches survive across renders while the toggle is on)
  const [globalExpandedConns, setGlobalExpandedConns] = useState<Set<string>>(
    new Set(),
  );
  const [globalExpandedSchemas, setGlobalExpandedSchemas] = useState<
    Set<string>
  >(new Set()); // key: `${connId}|${schema}`
  const [globalSchemaCache, setGlobalSchemaCache] = useState<
    Record<string, SchemaInfo[]>
  >({});
  const [globalRelCache, setGlobalRelCache] = useState<
    Record<string, RelationInfo[]>
  >({});
  const [globalLoadingConn, setGlobalLoadingConn] = useState<Set<string>>(
    new Set(),
  );
  const [globalLoadingSchema, setGlobalLoadingSchema] = useState<Set<string>>(
    new Set(),
  );
  const [globalCollapsedFolders, setGlobalCollapsedFolders] = useState<
    Set<string>
  >(new Set());
  const [globalError, setGlobalError] = useState<Record<string, string>>({});

  const navItems: NavItem[] = useMemo(
    () => [
      {
        key: "connection-overview",
        label: "Overview",
        icon: "▤",
        onClick: onOpenConnectionOverview,
      },
      {
        key: "sql",
        label: "SQL Editor",
        icon: "›_",
        // "+ new SQL" is a creation action, not a navigation — always pinned.
        onClick: () => onOpenSql(),
        alwaysPinned: true,
      },
      { key: "schema", label: "Schema", icon: "◇", onClick: onOpenSchema },
      { key: "history", label: "History", icon: "↻", onClick: onOpenHistory },
    ],
    [onOpenConnectionOverview, onOpenSql, onOpenSchema, onOpenHistory],
  );

  useIsomorphicLayoutEffect(() => {
    const stored = readInitialMode();
    if (stored !== "select") setModeState(stored);
  }, []);

  function setMode(next: Mode) {
    setModeState(next);
    try {
      window.localStorage.setItem(MODE_KEY, next);
    } catch {
      /* ignore */
    }
  }

  // Load list of schemas/databases when connection changes.
  useEffect(() => {
    if (!connectionId) {
      setSchemas([]);
      setRelations([]);
      setTreeRelations({});
      setExpanded(new Set());
      return;
    }
    let cancel = false;
    setLoadingSchemas(true);
    setError(null);
    transport
      .listSchemas(connectionId)
      .then((s) => {
        if (cancel) return;
        setSchemas(s);
        onSchemasLoaded(s);
      })
      .catch(
        (e) => !cancel && setError(e instanceof Error ? e.message : String(e)),
      )
      .finally(() => !cancel && setLoadingSchemas(false));
    return () => {
      cancel = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connectionId, transport, refreshToken]);

  // Reset cached tree relations when connection changes.
  useEffect(() => {
    treeGenRef.current += 1;
    setTreeRelations({});
    setExpanded(new Set());
    setLoadingSchema(null);
  }, [connectionId]);

  // After a create-schema/create-table the parent bumps refreshToken; drop
  // the tree-relations cache so the next expand re-fetches and any
  // already-expanded schema reloads via the activeSchema effect above.
  useEffect(() => {
    if (refreshToken === 0) return;
    treeGenRef.current += 1;
    setTreeRelations({});
    setLoadingSchema(null);
  }, [refreshToken]);

  // Load tables for the active schema (used by select mode and to highlight
  // the active table in tree mode).
  useEffect(() => {
    if (!connectionId || !activeSchema) {
      setRelations([]);
      return;
    }
    let cancel = false;
    setLoadingRelations(true);
    setError(null);
    transport
      .listRelations(connectionId, activeSchema)
      .then((r) => {
        if (cancel) return;
        setRelations(r);
        setTreeRelations((prev) => ({ ...prev, [activeSchema]: r }));
      })
      .catch(
        (e) => !cancel && setError(e instanceof Error ? e.message : String(e)),
      )
      .finally(() => !cancel && setLoadingRelations(false));
    return () => {
      cancel = true;
    };
  }, [connectionId, activeSchema, transport, refreshToken]);

  // In tree mode, ensure the active schema is auto-expanded.
  useEffect(() => {
    if (mode !== "tree" || !activeSchema) return;
    setExpanded((prev) => {
      if (prev.has(activeSchema)) return prev;
      const next = new Set(prev);
      next.add(activeSchema);
      return next;
    });
  }, [mode, activeSchema]);

  // Close picker on click-outside / Esc.
  useEffect(() => {
    if (!pickerOpen) {
      // A leftover filter would silently hide entries next time (and the
      // search box only shows up for long lists).
      setPickerFilter("");
      return;
    }
    const onClick = (e: MouseEvent) => {
      if (pickerRef.current && !pickerRef.current.contains(e.target as Node)) {
        setPickerOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPickerOpen(false);
    };
    document.addEventListener("mousedown", onClick);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onClick);
      document.removeEventListener("keydown", onKey);
    };
  }, [pickerOpen]);

  const userSchemas = useMemo(
    () => schemas.filter((s) => !s.isSystem),
    [schemas],
  );
  const systemSchemas = useMemo(
    () => schemas.filter((s) => s.isSystem),
    [schemas],
  );
  const pickerLabel = driver === "mysql" ? "Database" : "Schema";

  const filteredPickerUser = useMemo(() => {
    const q = pickerFilter.trim().toLowerCase();
    if (!q) return userSchemas;
    return userSchemas.filter((s) => s.name.toLowerCase().includes(q));
  }, [pickerFilter, userSchemas]);

  const filteredPickerSystem = useMemo(() => {
    const q = pickerFilter.trim().toLowerCase();
    if (!q) return systemSchemas;
    return systemSchemas.filter((s) => s.name.toLowerCase().includes(q));
  }, [pickerFilter, systemSchemas]);

  const filteredTables = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return relations;
    return relations.filter((r) => r.name.toLowerCase().includes(q));
  }, [filter, relations]);

  const sorted = useMemo(
    () => [...filteredTables].sort((a, b) => a.name.localeCompare(b.name)),
    [filteredTables],
  );

  async function toggleExpand(name: string) {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(name)) {
        next.delete(name);
      } else {
        next.add(name);
      }
      return next;
    });
    if (!treeRelations[name] && connectionId) {
      const gen = treeGenRef.current;
      setLoadingSchema(name);
      try {
        const rels = await transport.listRelations(connectionId, name);
        if (gen !== treeGenRef.current) return;
        setTreeRelations((r) => ({ ...r, [name]: rels }));
      } catch (e) {
        if (gen !== treeGenRef.current) return;
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (gen === treeGenRef.current) {
          setLoadingSchema((prev) => (prev === name ? null : prev));
        }
      }
    }
  }

  /** Picking a database from the dropdown opens its overview tab AND seeds
   * the sidebar so the tables list switches over. Single-click opens as
   * preview; double-click pins. */
  function selectDatabase(name: string, opts?: OpenOpts) {
    onChangeSchema(name);
    onOpenDatabase(name, opts);
    setPickerOpen(false);
    setPickerFilter("");
  }

  function isNavActive(key: WorkspaceTabKind): boolean {
    if (!activeTab) return false;
    return activeTab.kind === key;
  }

  function isTableActive(schema: string, name: string): boolean {
    return (
      activeTab?.kind === "table" &&
      activeTab.schema === schema &&
      activeTab.name === name
    );
  }

  // ── Global tree: lazy loaders + grouping helpers ─────────────────────────
  // `force` re-fetches even when cached (after a create/drop); the old data
  // stays visible until the new one arrives.
  async function loadGlobalSchemas(connId: string, force = false) {
    if (!force && globalSchemaCache[connId]) return;
    setGlobalLoadingConn((prev) => {
      const next = new Set(prev);
      next.add(connId);
      return next;
    });
    setGlobalError((e) => {
      if (!e[connId]) return e;
      const { [connId]: _omit, ...rest } = e;
      return rest;
    });
    try {
      const list = await transport.listSchemas(connId);
      setGlobalSchemaCache((c) => ({ ...c, [connId]: list }));
    } catch (e) {
      setGlobalError((prev) => ({
        ...prev,
        [connId]: e instanceof Error ? e.message : String(e),
      }));
    } finally {
      setGlobalLoadingConn((prev) => {
        const next = new Set(prev);
        next.delete(connId);
        return next;
      });
    }
  }

  async function loadGlobalRelations(
    connId: string,
    schema: string,
    force = false,
  ) {
    const key = `${connId}|${schema}`;
    if (!force && globalRelCache[key]) return;
    setGlobalLoadingSchema((prev) => {
      const next = new Set(prev);
      next.add(key);
      return next;
    });
    // Clear a previous failure so a successful retry doesn't keep showing it.
    setGlobalError((e) => {
      if (!e[key]) return e;
      const { [key]: _omit, ...rest } = e;
      return rest;
    });
    try {
      const list = await transport.listRelations(connId, schema);
      setGlobalRelCache((c) => ({ ...c, [key]: list }));
    } catch (e) {
      setGlobalError((prev) => ({
        ...prev,
        [key]: e instanceof Error ? e.message : String(e),
      }));
    } finally {
      setGlobalLoadingSchema((prev) => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    }
  }

  function toggleGlobalConn(connId: string) {
    const willOpen = !globalExpandedConns.has(connId);
    setGlobalExpandedConns((prev) => {
      const next = new Set(prev);
      if (next.has(connId)) next.delete(connId);
      else next.add(connId);
      return next;
    });
    // Activate this connection so the workspace + top-nav follow what the
    // user is exploring. We do this on every expand click (not only the
    // first) because it matches the mental model of "I'm browsing this".
    if (willOpen && onSelectConnection && connId !== connectionId) {
      onSelectConnection(connId);
    }
    if (willOpen) void loadGlobalSchemas(connId);
  }

  function toggleGlobalSchema(connId: string, schema: string) {
    const key = `${connId}|${schema}`;
    const willOpen = !globalExpandedSchemas.has(key);
    setGlobalExpandedSchemas((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
    if (willOpen) void loadGlobalRelations(connId, schema);
  }

  function toggleGlobalFolder(folderKey: string) {
    setGlobalCollapsedFolders((prev) => {
      const next = new Set(prev);
      if (next.has(folderKey)) next.delete(folderKey);
      else next.add(folderKey);
      return next;
    });
  }

  function handleGlobalTableClick(
    connId: string,
    schema: string,
    name: string,
    opts?: OpenOpts,
  ) {
    if (onOpenTableInConnection) {
      onOpenTableInConnection(connId, schema, name, opts);
    } else if (connId === connectionId) {
      onOpenTable(schema, name, opts);
    }
  }

  /** Click on a schema in the global tree: expand/collapse AND open the
   * database-overview tab (switching connections if needed). Mirrors the
   * local tree mode, which both expands and opens. */
  function handleGlobalSchemaClick(
    connId: string,
    schema: string,
    opts?: OpenOpts,
  ) {
    toggleGlobalSchema(connId, schema);
    if (onOpenDatabaseInConnection) {
      onOpenDatabaseInConnection(connId, schema, opts);
    } else if (connId === connectionId) {
      onOpenDatabase(schema, opts);
    }
  }

  // Group connections by folder for the global tree. Mirrors ConnectionPicker.
  const globalGrouped = useMemo(() => {
    const map = new Map<string | null, ConnectionConfig[]>();
    map.set(null, []);
    for (const f of folders) map.set(f.id, []);
    for (const c of connections) {
      const key = c.folderId && map.has(c.folderId) ? c.folderId : null;
      const list = map.get(key) ?? [];
      list.push(c);
      map.set(key, list);
    }
    return map;
  }, [connections, folders]);

  // Create/drop/truncate bump refreshToken. The global tree has its own
  // caches, which kept showing dropped tables and missing new ones: reload
  // what's visible for the active connection and forget the rest so the next
  // expand fetches fresh data.
  useEffect(() => {
    if (refreshToken === 0 || !connectionId) return;
    const prefix = `${connectionId}|`;
    const expandedKeys = [...globalExpandedSchemas].filter((k) =>
      k.startsWith(prefix),
    );
    setGlobalRelCache((c) => {
      const next: Record<string, RelationInfo[]> = {};
      for (const [k, v] of Object.entries(c)) {
        if (!k.startsWith(prefix) || expandedKeys.includes(k)) next[k] = v;
      }
      return next;
    });
    if (globalSchemaCache[connectionId]) {
      void loadGlobalSchemas(connectionId, true);
    }
    for (const key of expandedKeys) {
      void loadGlobalRelations(connectionId, key.slice(prefix.length), true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshToken]);

  // Auto-expand the active connection the first time we enter global mode so
  // the user lands oriented rather than facing a fully-collapsed tree.
  useEffect(() => {
    if (!globalTreeView || !connectionId) return;
    setGlobalExpandedConns((prev) => {
      if (prev.has(connectionId)) return prev;
      const next = new Set(prev);
      next.add(connectionId);
      return next;
    });
    void loadGlobalSchemas(connectionId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [globalTreeView, connectionId]);

  return (
    <aside className="dv-sidebar">
      <nav className="dv-nav-group">
        <div className="dv-nav-group-label">Workspace</div>
        {navItems.map((item) => (
          <div
            key={item.key}
            className={clsx(
              "dv-nav-item",
              isNavActive(item.key) && "is-active",
            )}
            onClick={() =>
              item.alwaysPinned ? item.onClick() : item.onClick({ preview: true })
            }
            onDoubleClick={
              item.alwaysPinned
                ? undefined
                : () => item.onClick({ preview: false })
            }
            role="button"
            tabIndex={0}
          >
            <span className="dv-nav-item-icon">{item.icon}</span>
            <span>{item.label}</span>
          </div>
        ))}
      </nav>

      {!globalTreeView && connectionId && (
        <div className="dv-schema-picker" ref={pickerRef}>
          <div className="dv-schema-picker-label-row">
            <span className="dv-schema-picker-label">{pickerLabel}</span>
            {onCreateDatabase && (
              <button
                type="button"
                className="dv-icon-button"
                title={`Crear ${pickerLabel.toLowerCase()}`}
                aria-label={`Crear ${pickerLabel.toLowerCase()}`}
                onClick={onCreateDatabase}
              >
                +
              </button>
            )}
            <div
              className="dv-mode-toggle"
              role="group"
              aria-label="Modo de navegación"
              style={{ marginLeft: "auto" }}
            >
              <button
                type="button"
                title="Modo selección — elegí una database y ves sus tablas"
                aria-pressed={mode === "select"}
                className={clsx(mode === "select" && "is-active")}
                onClick={() => setMode("select")}
              >
                ≡
              </button>
              <button
                type="button"
                title="Modo árbol — todas las databases con sus tablas anidadas"
                aria-pressed={mode === "tree"}
                className={clsx(mode === "tree" && "is-active")}
                onClick={() => setMode("tree")}
              >
                ⊟
              </button>
            </div>
          </div>
          {mode === "select" && (
            <button
              type="button"
              className={clsx(
                "dv-schema-picker-trigger",
                !activeSchema && "is-empty",
              )}
              onClick={() => setPickerOpen((o) => !o)}
              onContextMenu={(e) => {
                const current = schemas.find((s) => s.name === activeSchema);
                if (current) openSchemaMenu(e, current.name, current.isSystem);
              }}
              title={
                activeSchema && onAdminAction ? "Clic derecho para acciones" : undefined
              }
              disabled={loadingSchemas || schemas.length === 0}
              aria-haspopup="listbox"
              aria-expanded={pickerOpen}
            >
              <span className="dv-schema-picker-icon">▸</span>
              <span className="dv-schema-picker-name">
                {loadingSchemas
                  ? "Cargando…"
                  : activeSchema
                  ? activeSchema
                  : userSchemas.length === 0
                  ? "Sin databases"
                  : "Elegí una"}
              </span>
              {activeSchema && relations.length > 0 && (
                <span className="dv-schema-picker-count">
                  {relations.length}
                </span>
              )}
              <span className="dv-schema-picker-icon">▾</span>
            </button>
          )}

          {mode === "select" && pickerOpen && (
            <div className="dv-schema-picker-popover" role="listbox">
              {schemas.length > 6 && (
                <div className="dv-schema-picker-search">
                  <input
                    type="search"
                    className="dv-input"
                    placeholder={`Filtrar ${pickerLabel.toLowerCase()}…`}
                    value={pickerFilter}
                    onChange={(e) => setPickerFilter(e.target.value)}
                    autoFocus
                  />
                </div>
              )}
              {filteredPickerUser.map((s) => (
                <div
                  key={s.name}
                  role="option"
                  aria-selected={s.name === activeSchema}
                  className={clsx(
                    "dv-schema-picker-option",
                    s.name === activeSchema && "is-active",
                  )}
                  onContextMenu={(e) => openSchemaMenu(e, s.name, s.isSystem)}
                  onClick={() => selectDatabase(s.name, { preview: true })}
                  onDoubleClick={() =>
                    selectDatabase(s.name, { preview: false })
                  }
                >
                  <span className="dv-schema-picker-option-check">
                    {s.name === activeSchema ? "✓" : ""}
                  </span>
                  <span style={{ flex: 1 }}>{s.name}</span>
                </div>
              ))}
              {filteredPickerSystem.length > 0 && (
                <>
                  <div className="dv-schema-picker-section-label">Sistema</div>
                  {filteredPickerSystem.map((s) => (
                    <div
                      key={s.name}
                      role="option"
                      aria-selected={s.name === activeSchema}
                      className={clsx(
                        "dv-schema-picker-option",
                        s.name === activeSchema && "is-active",
                      )}
                      onContextMenu={(e) => openSchemaMenu(e, s.name, s.isSystem)}
                      onClick={() => selectDatabase(s.name, { preview: true })}
                      onDoubleClick={() =>
                        selectDatabase(s.name, { preview: false })
                      }
                    >
                      <span className="dv-schema-picker-option-check">
                        {s.name === activeSchema ? "✓" : ""}
                      </span>
                      <span style={{ flex: 1 }}>{s.name}</span>
                      <span className="dv-schema-picker-option-tag">sys</span>
                    </div>
                  ))}
                </>
              )}
              {filteredPickerUser.length === 0 &&
                filteredPickerSystem.length === 0 && (
                  <div className="dv-empty" style={{ padding: 16, fontSize: fs(12) }}>
                    Sin resultados.
                  </div>
                )}
            </div>
          )}
        </div>
      )}

      {globalTreeView ? (
        renderGlobalTree({
          connections,
          folders,
          activeConnId: connectionId,
          activeSchemaName: activeSchema,
          activeTab,
          grouped: globalGrouped,
          expandedConns: globalExpandedConns,
          expandedSchemas: globalExpandedSchemas,
          schemaCache: globalSchemaCache,
          relCache: globalRelCache,
          loadingConn: globalLoadingConn,
          loadingSchemaSet: globalLoadingSchema,
          collapsedFolders: globalCollapsedFolders,
          errors: globalError,
          onToggleFolder: toggleGlobalFolder,
          onToggleConn: toggleGlobalConn,
          onSchemaClick: handleGlobalSchemaClick,
          onTableClick: handleGlobalTableClick,
          onConnContextMenu: (e, id, name) => openConnectionMenu(e, id, name),
          onSchemaContextMenu: (e, connId, schemaName, isSystem) =>
            openSchemaMenu(e, schemaName, isSystem, connId),
          onTableContextMenu: (e, connId, schemaName, name) =>
            openTableMenu(e, schemaName, name, connId),
        })
      ) : mode === "select" ? (
        <div className="dv-tables-section">
          <div className="dv-tables-header">
            <span>Tablas{activeSchema ? ` · ${relations.length}` : ""}</span>
            {onCreateTable && activeSchema && (
              <button
                type="button"
                className="dv-icon-button"
                title="Crear tabla"
                aria-label="Crear tabla"
                onClick={() => onCreateTable(activeSchema)}
                style={{ marginLeft: "auto" }}
              >
                +
              </button>
            )}
          </div>
          {activeSchema && (relations.length > 8 || filter) && (
            <div className="dv-tables-search">
              <input
                type="search"
                className="dv-input"
                placeholder="Filtrar tablas…"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
              />
            </div>
          )}
          <div className="dv-tables-list">
            {!connectionId && (
              <div className="dv-empty" style={{ padding: 16, fontSize: fs(12) }}>
                Elegí una conexión.
              </div>
            )}
            {connectionId && !activeSchema && !loadingSchemas && (
              <div className="dv-empty" style={{ padding: 16, fontSize: fs(12) }}>
                Elegí{" "}
                {pickerLabel.toLowerCase() === "database"
                  ? "una database"
                  : "un schema"}{" "}
                para ver sus tablas.
              </div>
            )}
            {connectionId && activeSchema && loadingRelations && (
              <div className="dv-empty" style={{ padding: 16, fontSize: fs(12) }}>
                Cargando…
              </div>
            )}
            {connectionId && error && <div className="dv-error">{error}</div>}
            {connectionId &&
              activeSchema &&
              !loadingRelations &&
              !error &&
              sorted.length === 0 && (
                <div className="dv-empty" style={{ padding: 16, fontSize: fs(12) }}>
                  {filter ? "Sin resultados." : "Sin tablas."}
                </div>
              )}
            {sorted.map((r) => {
              const isActive = isTableActive(r.schema, r.name);
              return (
                <div
                  key={`${r.schema}.${r.name}`}
                  className={clsx("dv-table-row", isActive && "is-active")}
                  onClick={() =>
                    onOpenTable(r.schema, r.name, { preview: true })
                  }
                  onDoubleClick={() =>
                    onOpenTable(r.schema, r.name, { preview: false })
                  }
                  onContextMenu={(e) => openTableMenu(e, r.schema, r.name)}
                  title={`${r.schema}.${r.name}${
                    r.approxRowCount != null
                      ? ` · ${r.approxRowCount.toLocaleString()} filas`
                      : ""
                  } — clic derecho para acciones`}
                >
                  <span className="dv-table-row-icon">
                    {r.kind === "view"
                      ? "◇"
                      : r.kind === "materialized_view"
                      ? "◈"
                      : "▦"}
                  </span>
                  <span className="dv-table-row-name">{r.name}</span>
                  {r.approxRowCount != null && (
                    <span className="dv-table-row-count">
                      {formatCount(r.approxRowCount)}
                    </span>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      ) : (
        <div className="dv-schema-tree">
          {!connectionId && (
            <div className="dv-empty" style={{ padding: 16, fontSize: fs(12) }}>
              Elegí una conexión.
            </div>
          )}
          {connectionId && loadingSchemas && (
            <div className="dv-empty" style={{ padding: 16, fontSize: fs(12) }}>
              Cargando…
            </div>
          )}
          {connectionId && error && <div className="dv-error">{error}</div>}
          {connectionId &&
            !loadingSchemas &&
            !error &&
            userSchemas.length === 0 &&
            systemSchemas.length === 0 && (
              <div className="dv-empty" style={{ padding: 16, fontSize: fs(12) }}>
                Sin{" "}
                {pickerLabel.toLowerCase() === "database"
                  ? "databases"
                  : "schemas"}
                .
              </div>
            )}
          {connectionId &&
            !loadingSchemas &&
            !error &&
            userSchemas.length + systemSchemas.length > 0 && (
              <div style={{ padding: "0 10px 8px" }}>
                <input
                  type="search"
                  className="dv-input"
                  placeholder="Buscar tabla en este connection…"
                  value={treeSearch}
                  onChange={(e) => setTreeSearch(e.target.value)}
                  autoComplete="off"
                  spellCheck={false}
                  style={{ width: "100%", fontSize: fs(12), padding: "4px 8px" }}
                />
                {treeSearch.trim() && (
                  <div
                    style={{
                      fontSize: fs(10),
                      color: "var(--dv-text-dim)",
                      marginTop: 4,
                    }}
                  >
                    Busca en schemas ya expandidos · expandí más para ampliar
                  </div>
                )}
              </div>
            )}
          {(() => {
            const q = treeSearch.trim().toLowerCase();
            const allSchemas = [...userSchemas, ...systemSchemas];
            if (!q) return allSchemas;
            // Schema matches by its own name OR by having a loaded relation
            // whose name matches the query.
            return allSchemas.filter((s) => {
              if (s.name.toLowerCase().includes(q)) return true;
              const rels = treeRelations[s.name];
              if (!rels) return false;
              return rels.some((r) => r.name.toLowerCase().includes(q));
            });
          })().map((s) => {
            const q = treeSearch.trim().toLowerCase();
            const searchActive = q.length > 0;
            // When searching: force-expand any schema that's still present
            // so its matching tables are visible without an extra click.
            const isExpanded = searchActive || expanded.has(s.name);
            const isActiveSchema = s.name === activeSchema;
            const rels = treeRelations[s.name];
            const loading = loadingSchema === s.name && !rels;
            const filteredRels = searchActive && rels
              ? rels.filter(
                  (r) =>
                    r.name.toLowerCase().includes(q) ||
                    s.name.toLowerCase().includes(q),
                )
              : rels;
            return (
              <div key={s.name}>
                <div
                  className={clsx(
                    "dv-schema-tree-head",
                    isActiveSchema && "is-active",
                    s.isSystem && "is-system",
                  )}
                  onClick={() => {
                    onChangeSchema(s.name);
                    onOpenDatabase(s.name, { preview: true });
                    void toggleExpand(s.name);
                  }}
                  onDoubleClick={() => {
                    onChangeSchema(s.name);
                    onOpenDatabase(s.name, { preview: false });
                  }}
                  onContextMenu={(e) => openSchemaMenu(e, s.name, s.isSystem)}
                  title={onAdminAction ? "Clic derecho para acciones" : undefined}
                >
                  <span className="dv-schema-tree-caret">
                    {isExpanded ? "▾" : "▸"}
                  </span>
                  <span className="dv-schema-tree-name">{s.name}</span>
                  {rels && (
                    <span className="dv-schema-tree-count">{rels.length}</span>
                  )}
                  {onCreateTable && !s.isSystem && (
                    <button
                      type="button"
                      className="dv-icon-button"
                      title="Crear tabla acá"
                      aria-label="Crear tabla"
                      onClick={(e) => {
                        e.stopPropagation();
                        onCreateTable(s.name);
                      }}
                      style={{ marginLeft: "auto" }}
                    >
                      +
                    </button>
                  )}
                </div>
                {isExpanded && (
                  <div className="dv-schema-tree-children">
                    {loading && (
                      <div className="dv-schema-tree-loading">cargando…</div>
                    )}
                    {!loading && !rels && searchActive && (
                      <div className="dv-schema-tree-loading">
                        expandí para indexar
                      </div>
                    )}
                    {!loading && rels && rels.length === 0 && (
                      <div className="dv-schema-tree-loading">sin tablas</div>
                    )}
                    {!loading &&
                      searchActive &&
                      rels &&
                      rels.length > 0 &&
                      filteredRels &&
                      filteredRels.length === 0 && (
                        <div className="dv-schema-tree-loading">
                          sin coincidencias
                        </div>
                      )}
                    {(filteredRels ?? []).map((r) => {
                      const isActive = isTableActive(r.schema, r.name);
                      return (
                        <div
                          key={`${r.schema}.${r.name}`}
                          className={clsx(
                            "dv-table-row",
                            "dv-table-row-nested",
                            isActive && "is-active",
                          )}
                          onClick={() =>
                            onOpenTable(r.schema, r.name, { preview: true })
                          }
                          onDoubleClick={() =>
                            onOpenTable(r.schema, r.name, { preview: false })
                          }
                          onContextMenu={(e) => openTableMenu(e, r.schema, r.name)}
                          title={`${r.schema}.${r.name}${
                            r.approxRowCount != null
                              ? ` · ${r.approxRowCount.toLocaleString()} filas`
                              : ""
                          } — clic derecho para acciones`}
                        >
                          <span className="dv-table-row-icon">
                            {r.kind === "view"
                              ? "◇"
                              : r.kind === "materialized_view"
                              ? "◈"
                              : "▦"}
                          </span>
                          <span className="dv-table-row-name">{r.name}</span>
                          {r.approxRowCount != null && (
                            <span className="dv-table-row-count">
                              {formatCount(r.approxRowCount)}
                            </span>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      <div className="dv-sidebar-footer">
        <span>
          {globalTreeView
            ? `${connections.length} conexiones`
            : mode === "tree"
            ? `${userSchemas.length} ${pickerLabel.toLowerCase()}s`
            : activeSchema
            ? `${relations.length} tablas`
            : `${userSchemas.length} ${pickerLabel.toLowerCase()}s`}
        </span>
        {appVersion && <span>{`v${appVersion}`}</span>}
      </div>
      {contextMenu && (
        <ContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          items={buildContextItems(contextMenu.target)}
          onClose={() => setContextMenu(null)}
        />
      )}
    </aside>
  );
}

function formatCount(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

interface GlobalTreeProps {
  connections: ConnectionConfig[];
  folders: Folder[];
  activeConnId: string | null;
  activeSchemaName: string | null;
  activeTab: WorkspaceTab | null;
  grouped: Map<string | null, ConnectionConfig[]>;
  expandedConns: Set<string>;
  expandedSchemas: Set<string>;
  schemaCache: Record<string, SchemaInfo[]>;
  relCache: Record<string, RelationInfo[]>;
  loadingConn: Set<string>;
  loadingSchemaSet: Set<string>;
  collapsedFolders: Set<string>;
  errors: Record<string, string>;
  onToggleFolder: (key: string) => void;
  onToggleConn: (id: string) => void;
  onSchemaClick: (connId: string, schema: string, opts?: OpenOpts) => void;
  onTableClick: (
    connId: string,
    schema: string,
    name: string,
    opts?: OpenOpts,
  ) => void;
  onConnContextMenu: (e: React.MouseEvent, connId: string, name: string) => void;
  onSchemaContextMenu: (
    e: React.MouseEvent,
    connId: string,
    schema: string,
    isSystem: boolean,
  ) => void;
  onTableContextMenu: (
    e: React.MouseEvent,
    connId: string,
    schema: string,
    name: string,
  ) => void;
}

function renderGlobalTree(p: GlobalTreeProps) {
  const {
    connections,
    folders,
    activeConnId,
    activeSchemaName,
    activeTab,
    grouped,
    expandedConns,
    expandedSchemas,
    schemaCache,
    relCache,
    loadingConn,
    loadingSchemaSet,
    collapsedFolders,
    errors,
    onToggleFolder,
    onToggleConn,
    onSchemaClick,
    onTableClick,
    onConnContextMenu,
    onSchemaContextMenu,
    onTableContextMenu,
  } = p;

  if (connections.length === 0) {
    return (
      <div className="dv-schema-tree">
        <div className="dv-empty" style={{ padding: 16, fontSize: fs(12) }}>
          Sin conexiones todavía.
        </div>
      </div>
    );
  }

  const orderedFolderIds = folders.map((f) => f.id);
  const noFolder = grouped.get(null) ?? [];

  function tableIsActive(connId: string, schema: string, name: string) {
    return (
      connId === activeConnId &&
      activeTab?.kind === "table" &&
      activeTab.schema === schema &&
      activeTab.name === name
    );
  }

  function renderFolderGroup(folder: Folder | null, conns: ConnectionConfig[]) {
    if (conns.length === 0) return null;
    const folderKey = folder?.id ?? "__none__";
    const collapsed = collapsedFolders.has(folderKey);
    const label = folder ? folder.name : "Sin carpeta";
    const color = folder?.color ?? "neutral";

    return (
      <div key={folderKey} className="dv-conn-tree-folder">
        <button
          type="button"
          className="dv-conn-tree-folder-head"
          onClick={() => onToggleFolder(folderKey)}
          aria-expanded={!collapsed}
        >
          <span className="dv-schema-tree-caret">
            {collapsed ? "▸" : "▾"}
          </span>
          <span className={clsx("dv-tone-dot", `is-${color}`)} aria-hidden />
          <span className="dv-conn-tree-folder-name">{label}</span>
          <span className="dv-schema-tree-count">{conns.length}</span>
        </button>
        {!collapsed && (
          <div className="dv-conn-tree-folder-children">
            {conns.map((c) => renderConnection(c))}
          </div>
        )}
      </div>
    );
  }

  function renderConnection(c: ConnectionConfig) {
    const isExpanded = expandedConns.has(c.id);
    const isActive = c.id === activeConnId;
    const schemas = schemaCache[c.id];
    const userSchemas = schemas?.filter((s) => !s.isSystem) ?? [];
    const sysSchemas = schemas?.filter((s) => s.isSystem) ?? [];
    const loadingSchemas = loadingConn.has(c.id);
    const err = errors[c.id];

    return (
      <div key={c.id} className="dv-conn-tree-conn">
        <div
          className={clsx(
            "dv-conn-tree-conn-head",
            isActive && "is-active",
          )}
          onClick={() => onToggleConn(c.id)}
          onContextMenu={(e) => onConnContextMenu(e, c.id, c.name)}
          role="button"
          tabIndex={0}
          title={`${c.driver} · ${c.host}:${c.port} — clic derecho para acciones`}
        >
          <span className="dv-schema-tree-caret">
            {isExpanded ? "▾" : "▸"}
          </span>
          <span className="dv-conn-tree-conn-body">
            <span className="dv-conn-tree-conn-name">{c.name}</span>
            <span className="dv-conn-tree-conn-sub">
              {c.driver} · {c.host}
            </span>
          </span>
          {isActive && <span className="dv-topbar-status-dot" />}
        </div>
        {isExpanded && (
          <div className="dv-conn-tree-conn-children">
            {loadingSchemas && !schemas && (
              <div className="dv-schema-tree-loading">cargando…</div>
            )}
            {err && (
              <div
                className="dv-error"
                style={{ margin: "4px 12px", fontSize: fs(11) }}
              >
                {err}
              </div>
            )}
            {!loadingSchemas &&
              schemas &&
              schemas.length === 0 &&
              !err && (
                <div className="dv-schema-tree-loading">sin databases</div>
              )}
            {[...userSchemas, ...sysSchemas].map((s) =>
              renderSchema(c, s),
            )}
          </div>
        )}
      </div>
    );
  }

  function renderSchema(c: ConnectionConfig, s: SchemaInfo) {
    const key = `${c.id}|${s.name}`;
    const isExpanded = expandedSchemas.has(key);
    const rels = relCache[key];
    const loading = loadingSchemaSet.has(key) && !rels;
    const isActiveSchema =
      c.id === activeConnId && s.name === activeSchemaName;
    const err = errors[key];

    return (
      <div key={key} className="dv-conn-tree-schema">
        <div
          className={clsx(
            "dv-conn-tree-schema-head",
            isActiveSchema && "is-active",
            s.isSystem && "is-system",
          )}
          onClick={() => onSchemaClick(c.id, s.name, { preview: true })}
          onDoubleClick={() => onSchemaClick(c.id, s.name, { preview: false })}
          onContextMenu={(e) =>
            onSchemaContextMenu(e, c.id, s.name, s.isSystem)
          }
        >
          <span className="dv-schema-tree-caret">
            {isExpanded ? "▾" : "▸"}
          </span>
          <span className="dv-conn-tree-schema-name">{s.name}</span>
          {rels && (
            <span className="dv-schema-tree-count">{rels.length}</span>
          )}
        </div>
        {isExpanded && (
          <div className="dv-conn-tree-schema-children">
            {loading && (
              <div className="dv-schema-tree-loading">cargando…</div>
            )}
            {err && (
              <div
                className="dv-error"
                style={{ margin: "4px 12px", fontSize: fs(11) }}
              >
                {err}
              </div>
            )}
            {!loading && rels && rels.length === 0 && !err && (
              <div className="dv-schema-tree-loading">sin tablas</div>
            )}
            {(rels ?? []).map((r) => {
              const active = tableIsActive(c.id, r.schema, r.name);
              return (
                <div
                  key={`${r.schema}.${r.name}`}
                  className={clsx(
                    "dv-table-row",
                    "dv-conn-tree-table",
                    active && "is-active",
                  )}
                  onClick={() =>
                    onTableClick(c.id, r.schema, r.name, { preview: true })
                  }
                  onDoubleClick={() =>
                    onTableClick(c.id, r.schema, r.name, { preview: false })
                  }
                  onContextMenu={(e) =>
                    onTableContextMenu(e, c.id, r.schema, r.name)
                  }
                  title={`${c.name} · ${r.schema}.${r.name} — clic derecho para acciones`}
                >
                  <span className="dv-table-row-icon">
                    {r.kind === "view"
                      ? "◇"
                      : r.kind === "materialized_view"
                      ? "◈"
                      : "▦"}
                  </span>
                  <span className="dv-table-row-name">{r.name}</span>
                  {r.approxRowCount != null && (
                    <span className="dv-table-row-count">
                      {formatCount(r.approxRowCount)}
                    </span>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="dv-schema-tree dv-conn-tree">
      {orderedFolderIds.map((fid) => {
        const folder = folders.find((f) => f.id === fid);
        if (!folder) return null;
        const list = grouped.get(fid) ?? [];
        return renderFolderGroup(folder, list);
      })}
      {noFolder.length > 0 && renderFolderGroup(null, noFolder)}
    </div>
  );
}
