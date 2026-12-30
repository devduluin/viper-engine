import { jsonBody, operation, pageParameters, parameter, pathId } from './operations.js';

export const RESOURCE_PATHS = {
  '/api/v1/capabilities': { get: operation('getCapabilities', 'Read features and configured bounds', 'Capabilities') },
  '/api/v1/conversations': {
    post: { ...operation('createConversation', 'Create a scoped conversation', 'ConversationSnapshot', 201),
      requestBody: jsonBody('CreateConversation'),
    },
    get: { ...operation('listConversations', 'List the caller non-empty conversations, newest first (no messages)', 'ConversationPage'),
      parameters: pageParameters,
    },
  },
  '/api/v1/conversations/{conversationId}': {
    get: { ...operation('getConversation', 'Read a bounded public message page', 'ConversationSnapshot'),
      parameters: [pathId('conversationId'), ...pageParameters, parameter('history', 'query', {
        enum: ['recent', 'before', 'after', 'status'],
        description: 'Recent and before return chronological pages. After returns appended messages. Status reads metadata only.',
      })],
    },
  },
  '/api/v1/conversations/{conversationId}/title': {
    post: { ...operation('titleConversation', 'Rename (with title) or generate a short title from the first exchange (empty body)', 'ConversationTitle'),
      parameters: [pathId('conversationId')], requestBody: jsonBody('TitleConversation'),
    },
  },
  '/api/v1/conversations/{conversationId}/fork': {
    post: { ...operation('forkConversation', 'Branch: copy the history up to a final answer into a new conversation; the source is unchanged', 'ConversationForked', 201),
      parameters: [pathId('conversationId')], requestBody: jsonBody('ForkConversation'),
    },
  },
  '/api/v1/conversations/{conversationId}/delete': {
    post: { ...operation('deleteConversation', 'Delete from history (soft); runs and audit records are kept', 'ConversationDeleted'),
      parameters: [pathId('conversationId')], requestBody: jsonBody('DeleteConversation'),
    },
  },
  '/api/v1/approvals/{approvalId}/decision': {
    post: { ...operation('decideApproval', 'Accept/reject an exact server-owned proposal; does not dispatch a tool', 'ApprovalView'),
      parameters: [pathId('approvalId')], requestBody: jsonBody('DecideApproval'),
    },
  },
  '/api/v1/mcp/connections': {
    post: { ...operation('createConnection', 'Connect an operator-configured authorized MCP server', 'ConnectionView', 201),
      requestBody: jsonBody('CreateConnection'),
    },
    get: { ...operation('listConnections', 'List public connection state without credentials', 'ConnectionPage'),
      parameters: pageParameters,
    },
  },
  '/api/v1/mcp/connections/{connectionId}/disconnect': {
    post: { ...operation('disconnectConnection', 'Revoke connection and invalidate future dispatch', 'ConnectionView'),
      parameters: [pathId('connectionId')], requestBody: jsonBody('DisconnectConnection'),
    },
  },
} as const;
