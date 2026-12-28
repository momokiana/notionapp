import type {
  DshDirectoryReply,
  DshDirectoryRequest,
  RuntimeProject,
  RuntimeSession,
  RuntimeSessionAnswer,
  RuntimeSessionDetail,
  RuntimeSessionReceipt,
  RuntimeSessionSend,
  RuntimeTaskEvent,
  SubSession,
} from "@xiaoaixiaoai/protocol";

export interface RuntimeKnownFolder {
  id: string;
  title: string;
  path?: string;
  updatedAt?: number;
}

export interface RuntimeCreateInput {
  cwd?: string;
  projectId?: string;
  task?: string;
  requestId?: string;
}

export interface RuntimeCreatedSession {
  projectId: string;
  projectTitle?: string;
  sessionId: string;
  title: string;
  cwd?: string;
  state: RuntimeSession["state"];
  receiptId?: string;
}

export interface RuntimeAdapter {
  readonly sendEnabled?: boolean;
  list(): Promise<RuntimeProject[]>;
  originalWindow?(projectId: string, sessionId: string): boolean;
  enqueue?(input: RuntimeSessionSend, after: string | null): Promise<RuntimeSessionReceipt | undefined>;
  recoverTurn?(
    projectId: string,
    sessionId: string,
    requestId: string,
    text: string,
    after: string | null,
  ): string | undefined | Promise<string | undefined>;
  send(input: RuntimeSessionSend): Promise<RuntimeSessionReceipt>;
  browse?(input: DshDirectoryRequest): Promise<DshDirectoryReply>;
  detail?(projectId: string, sessionId: string, limit?: number): Promise<RuntimeSessionDetail>;
  answer?(input: RuntimeSessionAnswer): Promise<RuntimeSessionReceipt>;
  taskEvents?(): Promise<RuntimeTaskEvent[]> | RuntimeTaskEvent[];
  knownFolders?(): Promise<RuntimeKnownFolder[]> | RuntimeKnownFolder[];
  create?(input: RuntimeCreateInput): Promise<RuntimeCreatedSession>;
  interrupt?(projectId: string, sessionId: string): Promise<{ interrupted: boolean }>;
  children?(
    sessionId: string,
  ):
    | Array<Omit<SubSession, "key"> & { sessionId: string }>
    | Promise<Array<Omit<SubSession, "key"> & { sessionId: string }>>;
  descends?(sessionId: string, rootSessionId: string): boolean | Promise<boolean>;
  close?(): void;
}
