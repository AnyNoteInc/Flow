import { z } from 'zod';
import { credentialLiteral } from './sensitive.ts';

/** The short name of an MCP server: the part of its tools' names that stands for it, and how a process asks for it. */
export const externalServerName = z.string().regex(/^[a-z][a-z0-9-]{0,23}$/)
  .refine(value => !credentialLiteral(value) && !['flow', 'flow-workflows', 'flow-watch', 'flow-memory', 'constructor', 'prototype'].includes(value));
