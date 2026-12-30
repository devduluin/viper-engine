import { array, digest, id, literal, object, ref, revision, text, uri } from './schema.js';
import { RUN_TOKEN_BUDGETS } from '../models/budget-profiles.js';

export const REQUEST_SCHEMAS = {
  CreateConversation: object({ title: { type: 'string', minLength: 1, maxLength: 200 } }, []),
  ResourceSelection: object({ connectionId: id, uri }),
  PromptSelection: object({ connectionId: id, name: text,
    arguments: { type: 'object', maxProperties: 32, additionalProperties: { type: 'string', maxLength: 4096 } },
  }, ['connectionId', 'name']),
  ContextSelection: object({ resources: array(ref('ResourceSelection'), 16),
    prompts: array(ref('PromptSelection'), 16),
  }, []),
  StartRun: object({ input: ref('UserInput'), context: ref('ContextSelection'),
    options: object({ effort: { enum: ['low', 'medium', 'high'] }, delegation: { enum: ['off', 'auto'] },
      tokenBudget: { enum: RUN_TOKEN_BUDGETS },
      clientTools: { type: 'array', maxItems: 8, uniqueItems: true, items: { type: 'string', pattern: '^[a-z][a-z0-9_]{0,31}$' } },
    }, []) }, ['input']),
  ClientToolResult: object({ toolCallId: id, outcome: { enum: ['success', 'error'] }, data: { type: 'object' },
    message: { type: 'string', minLength: 1, maxLength: 500 },
    // Why the client could not run the tool (e.g. not_allowed, timeout); logged, never shown to the model.
    code: { type: 'string', pattern: '^[a-z_]{1,32}$' } }, ['toolCallId', 'outcome']),
  SubmitInput: object({ inputId: id, expectedRevision: revision, input: ref('UserInput') }),
  SteerRun: object({ inputId: id, input: ref('UserInput') }),
  CancelRun: object({}),
  DeleteConversation: object({}),
  TitleConversation: object({ title: { type: 'string', minLength: 1, maxLength: 200, pattern: '\\S' } }, []),
  ForkConversation: object({ untilMessageId: id, title: { type: 'string', minLength: 1, maxLength: 200, pattern: '\\S' } }, ['untilMessageId']),
  McpToolRef: object({ connectionId: id, serverId: id, name: text,
    definitionVersion: { type: 'string', minLength: 1, maxLength: 256 },
  }),
  ApprovalBinding: object({ runId: id, toolCallId: id, tool: ref('McpToolRef'), argumentsDigest: digest }),
  DecideApproval: object({ expectedRevision: revision, proposal: ref('ApprovalBinding'),
    decision: { enum: ['accept', 'reject'] },
  }),
  // Server definitions/transports are operator-configured; no client-provided secret/command/URL.
  CreateConnection: object({ serverId: id }),
  DisconnectConnection: object({ expectedRevision: revision }),
  SchemaVersion: literal(1),
} as const;
