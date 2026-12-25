/** The lazy module loads and the research web lease record shared by the wiz-browser CLI and its MCP hooks. */

export const loadSession = () => import("../src/storage/session.ts");
export const loadTasks = () => import("./tasks.ts");
export const loadWeb = () => import("./web.ts");
export const loadReaper = () => import("./session-reaper.ts");

/** The research web server a session holds: its process and base URL, saved in the session's meta. */
export interface ResearchWebMeta {
  pid: number;
  base: string;
}
