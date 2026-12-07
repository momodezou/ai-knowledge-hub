import { randomUUID } from 'node:crypto';
import { Controller, Del, Get, HttpStatus, Inject, Param, Patch, Post } from '@midwayjs/core';
import type { Context } from '@midwayjs/koa';
import { AuthenticationMiddleware, getAuthenticatedSession } from '../middleware/authentication.middleware.js';
import { readMarkdownJson } from '../middleware/markdown-request.middleware.js';
import { DocumentService } from '../service/document.service.js';
import { readCreateMarkdown, readDocumentList, readSaveMarkdown } from '../utils/document-validation.js';
import { readResourceId } from '../utils/resource-query.js';

function reply<T>(ctx: Context, data: T, status = HttpStatus.OK) {
  ctx.set('Cache-Control', 'no-store');
  ctx.status = status;
  return { data, requestId: randomUUID() };
}

@Controller('/knowledge-bases/:id/documents', { sensitive: true, middleware: [AuthenticationMiddleware] })
export class KnowledgeBaseDocumentsController {
  @Inject() ctx!: Context;
  @Inject() documents!: DocumentService;

  @Get('/')
  async list(@Param('id') id: string) {
    const { user } = getAuthenticatedSession(this.ctx);
    return reply(this.ctx, await this.documents.list(user.id, readResourceId(id), readDocumentList(this.ctx.query)));
  }

  @Post('/markdown')
  async create(@Param('id') id: string) {
    const { user } = getAuthenticatedSession(this.ctx);
    const knowledgeBaseId = readResourceId(id);
    const input = readCreateMarkdown(await readMarkdownJson(this.ctx));
    return reply(this.ctx, await this.documents.createMarkdown(user.id, knowledgeBaseId, input), HttpStatus.CREATED);
  }
}

@Controller('/documents', { sensitive: true, middleware: [AuthenticationMiddleware] })
export class DocumentController {
  @Inject() ctx!: Context;
  @Inject() documents!: DocumentService;

  @Get('/:id')
  async detail(@Param('id') id: string) {
    const { user } = getAuthenticatedSession(this.ctx);
    return reply(this.ctx, await this.documents.get(user.id, readResourceId(id)));
  }

  @Get('/:id/content')
  async content(@Param('id') id: string) {
    const { user } = getAuthenticatedSession(this.ctx);
    return reply(this.ctx, await this.documents.getContent(user.id, readResourceId(id)));
  }

  @Patch('/:id/content')
  async save(@Param('id') id: string) {
    const { user } = getAuthenticatedSession(this.ctx);
    const documentId = readResourceId(id);
    const input = readSaveMarkdown(await readMarkdownJson(this.ctx));
    return reply(this.ctx, await this.documents.saveMarkdown(user.id, documentId, input));
  }

  @Post('/:id/retry')
  async retry(@Param('id') id: string) {
    const { user } = getAuthenticatedSession(this.ctx);
    return reply(this.ctx, await this.documents.retry(user.id, readResourceId(id)), HttpStatus.ACCEPTED);
  }

  @Del('/:id')
  async remove(@Param('id') id: string) {
    const { user } = getAuthenticatedSession(this.ctx);
    await this.documents.delete(user.id, readResourceId(id));
    this.ctx.set('Cache-Control', 'no-store');
    this.ctx.status = HttpStatus.NO_CONTENT;
  }
}
