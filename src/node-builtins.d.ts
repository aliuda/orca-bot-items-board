// Minimal ambient types for the Node built-ins the trusted worker uses. Orca's generated
// tsconfig ships no @types/node, and the plugin keeps zero node_modules, so declare only what
// src/orca-cli.ts actually calls.

declare const process: {
  readonly env: Record<string, string | undefined>
  readonly platform: string
  readonly execPath: string
}

declare module 'node:child_process' {
  export interface ExecFileError extends Error {
    code?: string | number | null
    killed?: boolean
    signal?: string | null
  }
  export interface ExecFileOptions {
    timeout?: number
    maxBuffer?: number
    encoding?: 'utf8'
    windowsHide?: boolean
    env?: Record<string, string | undefined>
    cwd?: string
    signal?: AbortSignal
  }
  export interface ChildProcessHandle {
    kill(signal?: string): boolean
  }
  export function execFile(
    file: string,
    args: readonly string[],
    options: ExecFileOptions,
    callback: (error: ExecFileError | null, stdout: string, stderr: string) => void
  ): ChildProcessHandle
}

declare module 'node:fs/promises' {
  export function access(path: string, mode?: number): Promise<void>
}

declare module 'node:fs' {
  export const constants: { readonly X_OK: number }
}

declare module 'node:os' {
  export function tmpdir(): string
}

declare module 'node:path' {
  interface PathApi {
    join(...paths: string[]): string
    dirname(path: string): string
    basename(path: string): string
    normalize(path: string): string
    isAbsolute(path: string): boolean
  }
  export const win32: PathApi
  export const posix: PathApi
}
