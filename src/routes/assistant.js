/**
 * Conversation history for the on-device assistant, shared by the household.
 *
 * The model runs on each phone; this only stores what was said. Every member
 * of the household can see and continue every conversation. Which
 * conversation is open is a per-device choice made by the app, so a member
 * starting a new chat never switches anybody else's screen: it just shows up
 * first in the conversation list.
 *
 * Stored per message (userId = author):
 *   role "user"      content = what the user typed (metadata.fromAction /
 *                    modelText when it came from tapping a card button)
 *   role "assistant" metadata.kind "reply":    content = raw model reply,
 *                    including <a2ui-json> blocks (the app re-renders them)
 *                    metadata.kind "proposal": an expense the model proposed,
 *                    metadata.proposal + metadata.status (pending/saved/...)
 */
const express = require('express');
const router = express.Router();
const prisma = require('../lib/prisma');
const { authenticate } = require('../middleware/auth');
const { success, created, error, forbidden, notFound, serverError } = require('../lib/response');

router.use(authenticate);

const MAX_CONTENT_LENGTH = 20000;
const MAX_METADATA_LENGTH = 4000;
const MAX_MESSAGES_PER_REQUEST = 20;
const HISTORY_LIMIT = 200;
const CONVERSATIONS_LIMIT = 50;
const TITLE_LENGTH = 80;
const ROLES = new Set(['user', 'assistant']);
const CONVERSATION_ID = /^[A-Za-z0-9-]{8,64}$/;

const isMember = (user, householdId) =>
  user.householdMembers.some(m => m.householdId === householdId);

const authorSelect = { select: { id: true, name: true, avatarUrl: true } };

const serialize = (m) => ({
  id: m.id,
  conversationId: m.conversationId,
  role: m.role,
  content: m.content,
  metadata: m.metadata ?? null,
  author: m.user ?? null,
  createdAt: m.createdAt
});

/** Validate one message from the client; returns an error string or null. */
const invalidMessage = (m) => {
  if (!m || !ROLES.has(m.role)) return 'role must be "user" or "assistant"';
  if (typeof m.content !== 'string') return 'content must be a string';
  if (m.content.length > MAX_CONTENT_LENGTH) return `content is longer than ${MAX_CONTENT_LENGTH} characters`;
  if (m.metadata !== undefined && m.metadata !== null) {
    if (typeof m.metadata !== 'object' || Array.isArray(m.metadata)) return 'metadata must be an object';
    if (JSON.stringify(m.metadata).length > MAX_METADATA_LENGTH) return 'metadata is too large';
  }
  return null;
};

/**
 * GET /api/assistant/conversations?householdId=...
 * The household's conversations, most recent activity first:
 * { id, title, startedBy, messageCount, startedAt, lastMessageAt }.
 */
router.get('/conversations', async (req, res) => {
  try {
    const { householdId } = req.query;
    if (!householdId) return error(res, 'householdId is required');
    if (!isMember(req.user, householdId)) {
      return forbidden(res, 'You are not a member of this household');
    }

    const groups = await prisma.chatMessage.groupBy({
      by: ['conversationId'],
      where: { householdId, conversationId: { not: null } },
      _count: { _all: true },
      _min: { createdAt: true },
      _max: { createdAt: true },
      orderBy: { _max: { createdAt: 'desc' } },
      take: CONVERSATIONS_LIMIT
    });
    const ids = groups.map(g => g.conversationId);

    // First user message of each conversation: its title and who started it
    const firsts = await prisma.chatMessage.findMany({
      where: { householdId, conversationId: { in: ids }, role: 'user' },
      orderBy: { createdAt: 'asc' },
      distinct: ['conversationId'],
      select: { conversationId: true, content: true, user: authorSelect }
    });
    const firstById = new Map(firsts.map(f => [f.conversationId, f]));

    const conversations = groups.map(g => {
      const first = firstById.get(g.conversationId);
      const title = (first?.content || 'Conversación').replace(/\s+/g, ' ').trim();
      return {
        id: g.conversationId,
        title: title.length > TITLE_LENGTH ? `${title.slice(0, TITLE_LENGTH - 1)}…` : title,
        startedBy: first?.user ?? null,
        messageCount: g._count._all,
        startedAt: g._min.createdAt,
        lastMessageAt: g._max.createdAt
      };
    });

    return success(res, { conversations });
  } catch (err) {
    return serverError(res, err);
  }
});

/**
 * GET /api/assistant/history?householdId=...[&conversationId=...]
 * Messages of a conversation (default: the household's most recent one).
 */
router.get('/history', async (req, res) => {
  try {
    const { householdId } = req.query;
    if (!householdId) return error(res, 'householdId is required');
    if (!isMember(req.user, householdId)) {
      return forbidden(res, 'You are not a member of this household');
    }

    let conversationId = req.query.conversationId;
    if (!conversationId) {
      const latest = await prisma.chatMessage.findFirst({
        where: { householdId, conversationId: { not: null } },
        orderBy: { createdAt: 'desc' },
        select: { conversationId: true }
      });
      conversationId = latest?.conversationId;
    }
    if (!conversationId) {
      return success(res, { conversationId: null, messages: [] });
    }

    // Newest HISTORY_LIMIT messages, returned oldest first
    const messages = await prisma.chatMessage.findMany({
      where: { householdId, conversationId },
      orderBy: { createdAt: 'desc' },
      take: HISTORY_LIMIT,
      include: { user: authorSelect }
    });

    return success(res, {
      conversationId,
      messages: messages.reverse().map(serialize)
    });
  } catch (err) {
    return serverError(res, err);
  }
});

/**
 * POST /api/assistant/messages
 * Append the messages of one turn, in order. Any member can continue any
 * conversation of the household.
 * Body: { householdId, conversationId, messages: [{ role, content, metadata? }] }
 */
router.post('/messages', async (req, res) => {
  try {
    const { householdId, conversationId, messages } = req.body;
    if (!householdId || !conversationId || !Array.isArray(messages) || messages.length === 0) {
      return error(res, 'householdId, conversationId and a non-empty messages array are required');
    }
    if (!CONVERSATION_ID.test(conversationId)) {
      return error(res, 'conversationId must be 8-64 letters, digits or dashes');
    }
    if (messages.length > MAX_MESSAGES_PER_REQUEST) {
      return error(res, `At most ${MAX_MESSAGES_PER_REQUEST} messages per request`);
    }
    if (!isMember(req.user, householdId)) {
      return forbidden(res, 'You are not a member of this household');
    }
    for (const m of messages) {
      const problem = invalidMessage(m);
      if (problem) return error(res, problem);
    }

    // A conversation id belongs to one household only
    const elsewhere = await prisma.chatMessage.findFirst({
      where: { conversationId, householdId: { not: householdId } },
      select: { id: true }
    });
    if (elsewhere) {
      return forbidden(res, 'This conversation belongs to another household');
    }

    // One by one in a transaction so createdAt keeps the turn's order
    const saved = await prisma.$transaction(async (tx) => {
      const rows = [];
      for (const m of messages) {
        rows.push(await tx.chatMessage.create({
          data: {
            householdId,
            userId: req.user.id,
            conversationId,
            role: m.role,
            content: m.content,
            metadata: m.metadata ?? undefined
          },
          include: { user: authorSelect }
        }));
      }
      return rows;
    });

    return created(res, { messages: saved.map(serialize) });
  } catch (err) {
    return serverError(res, err);
  }
});

/**
 * PATCH /api/assistant/messages/:id
 * Replace a message's metadata, e.g. an expense proposal confirmed or
 * discarded. Any member of the household can do it.
 */
router.patch('/messages/:id', async (req, res) => {
  try {
    const { metadata } = req.body;
    const problem = invalidMessage({ role: 'assistant', content: '', metadata });
    if (problem || !metadata) return error(res, problem || 'metadata is required');

    const message = await prisma.chatMessage.findUnique({ where: { id: req.params.id } });
    if (!message || !message.conversationId || !isMember(req.user, message.householdId)) {
      return notFound(res, 'Message not found');
    }

    const updated = await prisma.chatMessage.update({
      where: { id: message.id },
      data: { metadata },
      include: { user: authorSelect }
    });
    return success(res, { message: serialize(updated) });
  } catch (err) {
    return serverError(res, err);
  }
});

module.exports = router;
