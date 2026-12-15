export interface TerminalInfo {
  id: string;
  agent: string;
  title: string;
  cwd: string;
  where: string;
  state: string;
  status: string;
  turn: number;
  cols: number;
  rows: number;
  foreground: string;
  statusMs: number;
  machine: string;
}

export interface ListResponse {
  terminals: TerminalInfo[];
  hiddenFinished: number;
  at: number;
}

export interface DetailResponse {
  terminal: TerminalInfo;
}

export interface ReadResponse {
  text: string;
  complete: boolean;
  how: string;
}

export type View = "login" | "inbox" | "terminal";
