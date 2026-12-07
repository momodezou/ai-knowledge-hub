import { randomUUID } from 'node:crypto';
import { Controller, Get, HttpStatus, Inject, Param, Patch, Post } from '@midwayjs/core';
import type { Context } from '@midwayjs/koa';
import { ApiError } from '../errors/api-error.js';
import { AuthenticationMiddleware, getAuthenticatedSession } from '../middleware/authentication.middleware.js';
import { readMarkdownJson } from '../middleware/markdown-request.middleware.js';
import { KnowledgeBaseService } from '../service/knowledge-base.service.js';
import { SemanticSearchService } from '../service/semantic-search.service.js';
import {
  readCreateKnowledgeBase, readKnowledgeBaseList, readUpdateKnowledgeBase,
} from '../utils/knowledge-base-validation.js';
import { readResourceId } from '../utils/resource-query.js';
import { readSemanticSearch } from '../utils/semantic-search-validation.js';

@Controller('/knowledge-bases', { sensitive: true, middleware: [AuthenticationMiddleware] })
export class KnowledgeBaseController {
  @Inject()
  ctx!: Context;

  @Inject()
  knowledgeBases!: KnowledgeBaseService;

  @Inject()
  semanticSearch!: SemanticSearchService;

  @Get('/')
  async list() {
    const { user } = getAuthenticatedSession(this.ctx);
    return this.reply(await this.knowledgeBases.list(user.id, readKnowledgeBaseList(this.ctx.query)));
  }

  @Post('/')
  async create() {
    const { user } = getAuthenticatedSession(this.ctx);
    const input = readCreateKnowledgeBase(this.jsonBody());
    return this.reply(await this.knowledgeBases.create(user.id, input), HttpStatus.CREATED);
  }

  @Get('/:id')
  async detail(@Param('id') id: string) {
    const { user } = getAuthenticatedSession(this.ctx);
    return this.reply(await this.knowledgeBases.get(user.id, readResourceId(id)));
  }

  @Patch('/:id')
  async update(@Param('id') id: string) {
    const { user } = getAuthenticatedSession(this.ctx);
    const input = readUpdateKnowledgeBase(this.jsonBody());
    return this.reply(await this.knowledgeBases.update(user.id, readResourceId(id), input));
  }

  @Post('/:id/search')
  async search(@Param('id') id: string) {
    const { user } = getAuthenticatedSession(this.ctx);
    const baseId = readResourceId(id);
    const input = readSemanticSearch(await readMarkdownJson(this.ctx, 8 * 1024));
    const control = new AbortController();
    const cancel = () => control.abort();
    this.ctx.res.once('close', cancel);
    if (this.ctx.res.destroyed) cancel();
    try {
      return this.reply(await this.semanticSearch.search(user.id, baseId, input, control.signal));
    } finally {
      this.ctx.res.off('close', cancel);
    }
  }

  private jsonBody(): unknown {
    if (!this.ctx.is('application/json')) throw new ApiError('UNSUPPORTED_MEDIA_TYPE');
    return this.ctx.request.body;
  }

  private reply<T>(data: T, status = HttpStatus.OK) {
    this.ctx.set('Cache-Control', 'no-store');
    this.ctx.status = status;
    return { data, requestId: randomUUID() };
  }
}
