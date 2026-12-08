import { randomUUID } from 'node:crypto';
import { Controller, Del, Get, HttpStatus, Inject, Param, Patch, Post } from '@midwayjs/core';
import type { Context } from '@midwayjs/koa';
import { AuthenticationMiddleware, getAuthenticatedSession } from '../middleware/authentication.middleware.js';
import { readMarkdownJson } from '../middleware/markdown-request.middleware.js';
import { ConversationService } from '../service/conversation.service.js';
import { RagService } from '../service/rag.service.js';
import { streamConversation } from '../utils/conversation-stream.js';
import { readAskConversation, readConversationPage, readConversationTitle } from '../utils/conversation-validation.js';
import { readResourceId } from '../utils/resource-query.js';

const conversationJsonLimit = 8 * 1024;

function reply<T>(ctx: Context, data: T, status = HttpStatus.OK) {
  ctx.status = status;
  return { data, requestId: randomUUID() };
}

@Controller('/knowledge-bases/:id/conversations', { sensitive: true, middleware: [AuthenticationMiddleware] })
export class KnowledgeBaseConversationController {
  @Inject() ctx!: Context;
  @Inject() conversations!: ConversationService;

  @Get('/')
  async list(@Param('id') id: string) {
    const { user } = getAuthenticatedSession(this.ctx);
    return reply(this.ctx, await this.conversations.list(user.id, readResourceId(id), readConversationPage(this.ctx.query)));
  }

  @Post('/')
  async create(@Param('id') id: string) {
    const { user } = getAuthenticatedSession(this.ctx);
    const baseId = readResourceId(id);
    const title = readConversationTitle(await readMarkdownJson(this.ctx, conversationJsonLimit), true);
    return reply(this.ctx, await this.conversations.create(user.id, baseId, title), HttpStatus.CREATED);
  }
}

@Controller('/conversations', { sensitive: true, middleware: [AuthenticationMiddleware] })
export class ConversationController {
  @Inject() ctx!: Context;
  @Inject() conversations!: ConversationService;
  @Inject() rag!: RagService;

  @Get('/:id')
  async detail(@Param('id') id: string) {
    const { user } = getAuthenticatedSession(this.ctx);
    return reply(this.ctx, await this.conversations.get(user.id, readResourceId(id)));
  }

  @Patch('/:id')
  async rename(@Param('id') id: string) {
    const { user } = getAuthenticatedSession(this.ctx);
    const conversationId = readResourceId(id);
    const title = readConversationTitle(await readMarkdownJson(this.ctx, conversationJsonLimit));
    return reply(this.ctx, await this.conversations.rename(user.id, conversationId, title));
  }

  @Del('/:id')
  async remove(@Param('id') id: string) {
    const { user } = getAuthenticatedSession(this.ctx);
    await this.conversations.remove(user.id, readResourceId(id));
    this.ctx.status = HttpStatus.NO_CONTENT;
  }

  @Get('/:id/messages')
  async messages(@Param('id') id: string) {
    const { user } = getAuthenticatedSession(this.ctx);
    return reply(this.ctx, await this.conversations.messages(user.id, readResourceId(id), readConversationPage(this.ctx.query, true)));
  }

  @Post('/:id/messages')
  async ask(@Param('id') id: string) {
    const { user } = getAuthenticatedSession(this.ctx);
    const conversationId = readResourceId(id);
    const input = readAskConversation(await readMarkdownJson(this.ctx, conversationJsonLimit));
    const control = new AbortController();
    const cancel = () => control.abort();
    this.ctx.res.once('close', cancel);
    if (this.ctx.res.destroyed) cancel();
    try {
      return reply(this.ctx, await this.rag.ask(user.id, conversationId, input, control.signal), HttpStatus.CREATED);
    } finally {
      this.ctx.res.off('close', cancel);
    }
  }

  @Post('/:id/messages/stream')
  async askStream(@Param('id') id: string) {
    const { user } = getAuthenticatedSession(this.ctx);
    const conversationId = readResourceId(id);
    const input = readAskConversation(await readMarkdownJson(this.ctx, conversationJsonLimit));
    await streamConversation(this.ctx, (signal, progress) => this.rag.ask(user.id, conversationId, input, signal, progress));
  }
}
