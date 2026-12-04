export interface ScriptEnvironment {
  id: string;
  label: string;
  language: 'r' | 'python';
}

export interface ScriptRun {
  id: string;
  conversationId: string;
  scriptName: string;
  scriptContent?: string;
  environmentId: string;
  status: 'running' | 'completed' | 'failed' | 'stopped';
  startedAt: string;
  finishedAt?: string;
  exitCode?: number | null;
  stdout: string;
  stderr: string;
  error?: string;
  artifacts: { name: string; size: number }[];
}

export interface RunScriptRequest {
  conversationId: string;
  environmentId: string;
  script: { name: string; content: string };
  files?: { name: string; content: string }[];
  inputs?: { name: string; bytes: Uint8Array }[];
}

export interface DesktopRunner {
  listEnvironments(): Promise<ScriptEnvironment[]>;
  start(request: RunScriptRequest): Promise<ScriptRun>;
  get(id: string): Promise<ScriptRun>;
  stop(id: string): Promise<ScriptRun>;
  list(conversationId: string): Promise<ScriptRun[]>;
  readArtifact(id: string, name: string): Promise<Uint8Array>;
  saveArtifact(id: string, name: string): Promise<boolean>;
}
