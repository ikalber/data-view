import type { DatabaseDriver } from "@data-view/core";
import { supportsRename, type AdminAction, type AdminTarget } from "../admin-sql";
import type { ContextMenuItem } from "./ContextMenu";

export interface DatabaseMenuHandlers {
  onAction: (action: AdminAction, target: AdminTarget) => void;
  /** Navigation / creation shortcuts; each entry is hidden when omitted. */
  onOpen?: () => void;
  onNewQuery?: () => void;
  onCreateTable?: () => void;
  onExport?: () => void;
}

/** Right-click menu of a database/schema, shared by the sidebar and both
 * overviews. System databases only get the harmless entries. */
export function buildDatabaseMenu(
  driver: DatabaseDriver,
  target: AdminTarget,
  isSystem: boolean,
  h: DatabaseMenuHandlers,
): ContextMenuItem[] {
  const what = target.kind;
  const act = (action: AdminAction) => () => h.onAction(action, target);
  const groups: ContextMenuItem[][] = [[], [], [], []];
  if (h.onOpen) groups[0]!.push({ label: "Abrir", onClick: h.onOpen });
  if (h.onNewQuery) groups[0]!.push({ label: "Nueva query", onClick: h.onNewQuery });
  if (!isSystem) {
    if (h.onCreateTable) {
      groups[0]!.push({ label: "Crear tabla acá…", onClick: h.onCreateTable });
    }
    if (h.onExport) groups[0]!.push({ label: "Exportar…", onClick: h.onExport });
    groups[1]!.push({ label: `Configurar ${what}…`, onClick: act("configure") });
    if (supportsRename(driver, target)) {
      groups[1]!.push({ label: "Renombrar…", onClick: act("rename") });
    }
    groups[2]!.push(
      { label: "Actualizar estadísticas…", onClick: act("analyze") },
      { label: "Optimizar tablas…", onClick: act("optimize") },
    );
    groups[3]!.push(
      { label: "Vaciar todas las tablas…", destructive: true, onClick: act("truncate-all") },
      { label: "Eliminar todas las tablas…", destructive: true, onClick: act("drop-tables") },
      { label: `Eliminar ${what}…`, destructive: true, onClick: act("drop") },
    );
  }
  return groups
    .filter((g) => g.length > 0)
    .flatMap((g, i) => (i > 0 ? [{ separator: true }, ...g] : g));
}
