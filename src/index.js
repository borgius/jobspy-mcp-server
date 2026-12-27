import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import crypto from 'node:crypto';
import express from 'express';
import cors from 'cors';
import logger from './logger.js';
import SseManager from './sseManager.js';
import {
  searchJobsPrompt,
  jobRecommendationsPrompt,
  resumeFeedbackPrompt,
} from './prompts/index.js';
import { searchJobsTool, searchJobsHandler } from './tools/index.js';

// Environment configuration
const PORT = process.env.JOBSPY_PORT || 9423;
const HOST = process.env.JOBSPY_HOST || '127.0.0.1';
const ENABLE_SSE = !!(process.env.ENABLE_SSE | 0);
const API_TOKEN = process.env.JOBSPY_API_TOKEN || '';
const ALLOWED_ORIGINS = (process.env.JOBSPY_ALLOWED_ORIGINS || '')
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

function requireAuth(req, res, next) {
  if (!API_TOKEN) {
    return res.status(401).json({
      error: 'JOBSPY_API_TOKEN must be configured for HTTP/SSE access',
    });
  }

  const authHeader = req.get('authorization') || '';
  const bearerToken = authHeader.startsWith('Bearer ')
    ? authHeader.slice(7).trim()
    : '';
  const provided = bearerToken || req.get('x-api-key') || '';

  const expectedBuf = Buffer.from(API_TOKEN);
  const providedBuf = Buffer.from(provided);
  if (
    expectedBuf.length !== providedBuf.length ||
    !crypto.timingSafeEqual(expectedBuf, providedBuf)
  ) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  return next();
}

// Create the MCP server
const server = new McpServer({
  name: 'JobSpy MCP Server',
  version: '1.0.0',
  description:
    'A Model Context Protocol server that enables searching for jobs across various platforms',
});

const sseManager = new SseManager(server);

searchJobsPrompt(server);
jobRecommendationsPrompt(server);
resumeFeedbackPrompt(server);
searchJobsTool(server, sseManager);

// Initialize transports
let stdioTransport = null;
let httpServer = null;

// Start the server with configured transports
async function runServer() {
  logger.info('Starting JobSpy MCP server...');

  try {
    // Initialize and connect transports
    const connectedTransports = [];

    // Set up SSE transport if enabled
    if (ENABLE_SSE) {
      if (!LOOPBACK_HOSTS.has(HOST) && !API_TOKEN) {
        throw new Error(
          `Refusing to bind HTTP/SSE server to non-loopback host ${HOST} without JOBSPY_API_TOKEN`,
        );
      }
      try {
        // Create Express app
        const app = express();

        // Configure CORS
        if (ALLOWED_ORIGINS.length > 0) {
          app.use(cors({ origin: ALLOWED_ORIGINS }));
        }

        // Configure Express middleware
        app.use(express.json());

        // Health check endpoint
        app.get('/health', (req, res) => {
          res.status(200).json({ status: 'ok' });
        });

        // SSE endpoint for client connections
        app.get('/sse', requireAuth, async (req, res) => {
          const transport = sseManager.createTransport('/messages', res);

          res.on('close', () => {
            sseManager.removeTransport(transport.sessionId);
            logger.info(`Client disconnected: ${transport.sessionId}`);
          });

          await server.connect(transport);
          logger.info(`New SSE client connected: ${transport.sessionId}`);
        });

        // Message handling endpoint
        app.post('/messages', requireAuth, async (req, res) => {
          const transport = sseManager.getTransport(req);

          if (transport) {
            await transport.handlePostMessage(req, res, req.body);
          } else {
            res.status(400).send('No transport found for sessionId');
          }
        });

        app.post('/api', requireAuth, async (req, res) => {
          try {
            const data = searchJobsHandler(req.body);
            res.json(data);
          } catch (error) {
            logger.error('Error handling /api request', { error: error.message });
            res.status(400).json({ error: error.message });
          }
        });

        // Start the Express server
        httpServer = app.listen(PORT, HOST, () => {
          logger.info(`SSE server listening at http://${HOST}:${PORT}`);
        });

        connectedTransports.push('SSE');

        logger.info(`SSE transport listening at http://${HOST}:${PORT}/sse`);
        logger.info(
          `Send endpoint available at http://${HOST}:${PORT}/messages`,
        );
      } catch (error) {
        logger.error('Failed to connect SSE transport', {
          error: error.message,
          stack: error.stack,
        });
      }
    } else {
      // Set up stdio transport if no SSE
      try {
        stdioTransport = new StdioServerTransport();
        await server.connect(stdioTransport);
        connectedTransports.push('stdio');

        logger.info('Stdio transport connected');
      } catch (error) {
        logger.error('Failed to connect stdio transport', {
          error: error.message,
        });
      }
    }

    // Ensure at least one transport is connected
    if (connectedTransports.length === 0) {
      throw new Error('No transports connected. Check configuration.');
    }

    logger.info(
      `Server successfully connected with transports: ${connectedTransports.join(
        ', ',
      )}`,
    );
  } catch (error) {
    logger.error('Server connection error', {
      error: error.message,
      stack: error.stack,
    });
    process.exit(1);
  }
}

// Handle graceful shutdown
async function shutdown() {
  logger.info('Shutting down JobSpy MCP server...');

  try {
    // Disconnect all transports gracefully
    await server.disconnect();

    // Close HTTP server if it exists
    if (httpServer) {
      httpServer.close(() => {
        logger.info('HTTP server closed');
      });
    }

    logger.info('Server shutdown complete');
  } catch (error) {
    logger.error('Error during shutdown', { error: error.message });
  } finally {
    // Give logger time to flush
    setTimeout(() => process.exit(0), 100);
  }
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

// Run the server
runServer().catch((error) => {
  logger.error('Unhandled error in server', { error: error.message });
  process.exit(1);
});
