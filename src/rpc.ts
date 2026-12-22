import type { Rpc } from "@opencode/plugin/rpc"

export interface KernelItem {
  filePath: string
  kind: "managed" | "attached" | "server"
  status: "idle" | "busy" | "external" | "debugging" | "disconnected"
  kernelName?: string
  kernelSession?: string
  language?: string
  languageVersion?: string
  externalCount?: number
  serverUrl?: string
  kernelId?: string
}

export interface KernelCandidate {
  connectionFile?: string
  serverUrl?: string
  kernelId?: string
  kernelName?: string
  filePath?: string
}

export interface KernelSnapshot {
  enabled: boolean
  selected?: string
  kernels: KernelItem[]
  available?: KernelCandidate[]
  error?: string
}

export interface KernelCommand {
  sessionID: string
  action: "snapshot" | "select" | "discover" | "attach" | "detach" | "start" | "interrupt" | "resume" | "shutdown"
  filePath?: string
  connectionFile?: string
  serverUrl?: string
  kernelId?: string
}

const cellSchema = {
  type: "object",
  properties: {
    cellIndex: { type: "integer", minimum: 0 },
    cellType: { type: "string", enum: ["code", "markdown", "raw"] },
    languageId: { type: "string" },
    text: { type: "string" },
    uri: { type: "string" },
    startLine: { type: "integer", minimum: 0 },
    endLine: { type: "integer", minimum: 0 },
    lineCount: { type: "integer", minimum: 0 }
  },
  required: ["cellIndex", "cellType", "languageId", "text", "startLine", "endLine", "lineCount"],
  additionalProperties: false
} as const

const documentSchema = {
  type: "object",
  properties: {
    filePath: { type: "string" },
    notebookUri: { type: "string" },
    languageId: { type: "string" },
    fileExtension: { type: "string" },
    kernelName: { type: "string" },
    pythonPath: { type: "string" },
    text: { type: "string" },
    sanitizedText: { type: "string" },
    cells: { type: "array", items: cellSchema }
  },
  required: ["filePath", "languageId", "text", "cells"],
  additionalProperties: false
} as const

const notebookDocumentOutputSchema = {
  type: "object",
  properties: {
    filePath: { type: "string" },
    notebookDocument: {
      type: "object",
      properties: {
        uri: { type: "string" },
        notebookType: { type: "string" },
        version: { type: "integer", minimum: 0 },
        cells: {
          type: "array",
          items: {
            type: "object",
            properties: {
              kind: { type: "integer", enum: [1, 2] },
              document: { type: "string" }
            },
            required: ["kind", "document"],
            additionalProperties: false
          }
        }
      },
      required: ["uri", "notebookType", "version", "cells"],
      additionalProperties: false
    },
    cellTextDocuments: {
      type: "array",
      items: {
        type: "object",
        properties: {
          uri: { type: "string" },
          languageId: { type: "string" },
          version: { type: "integer", minimum: 0 },
          text: { type: "string" }
        },
        required: ["uri", "languageId", "version", "text"],
        additionalProperties: false
      }
    }
  },
  required: ["filePath", "notebookDocument", "cellTextDocuments"],
  additionalProperties: false
} as const

const kernelFields = {
  filePath: { type: "string" },
  serverUrl: { type: "string" },
  kernelId: { type: "string" }
} as const

const kernelMethod = {
  input: {
    type: "object",
    properties: {
      sessionID: { type: "string", minLength: 1 },
      action: {
        type: "string",
        enum: ["snapshot", "select", "discover", "attach", "detach", "start", "interrupt", "resume", "shutdown"]
      },
      ...kernelFields,
      connectionFile: { type: "string" }
    },
    required: ["sessionID", "action"],
    additionalProperties: false
  },
  output: {
    type: "object",
    properties: {
      enabled: { type: "boolean" },
      selected: { type: "string" },
      error: { type: "string" },
      kernels: {
        type: "array",
        items: {
          type: "object",
          properties: {
            ...kernelFields,
            kind: { type: "string", enum: ["managed", "attached", "server"] },
            status: { type: "string", enum: ["idle", "busy", "external", "debugging", "disconnected"] },
            kernelName: { type: "string" },
            kernelSession: { type: "string" },
            language: { type: "string" },
            languageVersion: { type: "string" },
            externalCount: { type: "integer", minimum: 0 }
          },
          required: ["filePath", "kind", "status"],
          additionalProperties: false
        }
      },
      available: {
        type: "array",
        items: {
          type: "object",
          properties: {
            ...kernelFields,
            connectionFile: { type: "string" },
            kernelName: { type: "string" }
          },
          additionalProperties: false
        }
      }
    },
    required: ["enabled", "kernels"],
    additionalProperties: false
  }
} as const

export const NotebookRpc = {
  id: "opencode-ipynb",
  methods: {
    kernel: kernelMethod,
    document: {
      input: {
        type: "object",
        properties: {
          filePath: { type: "string" }
        },
        required: ["filePath"],
        additionalProperties: false
      },
      output: documentSchema,
      errors: {
        outside_worktree: {
          type: "object",
          properties: { message: { type: "string" } },
          required: ["message"],
          additionalProperties: false
        },
        not_found: {
          type: "object",
          properties: { message: { type: "string" } },
          required: ["message"],
          additionalProperties: false
        },
        invalid_notebook: {
          type: "object",
          properties: { message: { type: "string" } },
          required: ["message"],
          additionalProperties: false
        },
        aborted: {
          type: "object",
          properties: { message: { type: "string" } },
          required: ["message"],
          additionalProperties: false
        }
      }
    },
    notebookDocument: {
      input: {
        type: "object",
        properties: {
          filePath: { type: "string" }
        },
        required: ["filePath"],
        additionalProperties: false
      },
      output: notebookDocumentOutputSchema,
      errors: {
        outside_worktree: {
          type: "object",
          properties: { message: { type: "string" } },
          required: ["message"],
          additionalProperties: false
        },
        not_found: {
          type: "object",
          properties: { message: { type: "string" } },
          required: ["message"],
          additionalProperties: false
        },
        invalid_notebook: {
          type: "object",
          properties: { message: { type: "string" } },
          required: ["message"],
          additionalProperties: false
        },
        aborted: {
          type: "object",
          properties: { message: { type: "string" } },
          required: ["message"],
          additionalProperties: false
        }
      }
    }
  },
  events: {
    kernelChanged: {
      schema: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        required: ["sessionID"],
        additionalProperties: false
      }
    },
    changed: {
      schema: {
        type: "object",
        properties: {
          filePath: { type: "string" }
        },
        required: ["filePath"],
        additionalProperties: false
      }
    }
  }
} as const satisfies Rpc.PortableDefinition

export type NotebookRpc = typeof NotebookRpc
