import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type {
  PromptTemplate,
  PromptTemplateInput,
} from '../shared/types';

interface StoredPromptTemplates {
  version: 1;
  templates: PromptTemplate[];
}

export interface PromptTemplateStore {
  list(): Promise<PromptTemplate[]>;
  save(input: PromptTemplateInput): Promise<PromptTemplate>;
  delete(id: string): Promise<void>;
}

const builtInTemplates: readonly PromptTemplate[] = [
  {
    id: 'portrait',
    name: '人像特写',
    prompt: '自然光人像，主体居中，柔和背景虚化，细腻皮肤质感，真实镜头感',
    category: 'portrait',
    builtIn: true,
  },
  {
    id: 'product',
    name: '产品主图',
    prompt: '简洁背景的产品商业摄影，主体完整，材质清晰，柔和棚拍光，构图留白',
    category: 'product',
    builtIn: true,
  },
  {
    id: 'anime-portrait',
    name: '动漫人像',
    prompt: '精致的动漫人物半身像，清晰线稿，柔和赛璐璐上色，角色表情自然，背景简洁',
    category: 'anime-portrait',
    builtIn: true,
  },
  {
    id: 'layout',
    name: '海报构图',
    prompt: '清晰的版式层级，主体突出，标题与辅助文字区域留白，网格对齐，适合后期排版',
    category: 'layout',
    builtIn: true,
  },
];

function copyTemplate(template: PromptTemplate): PromptTemplate {
  return { ...template };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isMissingFile(error: unknown): boolean {
  return isRecord(error) && error.code === 'ENOENT';
}

function validateName(value: unknown): string {
  if (typeof value !== 'string') {
    throw new Error('Prompt template name must be a string');
  }
  const name = value.trim();
  if (name.length < 1 || name.length > 80) {
    throw new Error('Prompt template name must contain 1-80 characters');
  }
  return name;
}

function validatePrompt(value: unknown): string {
  if (typeof value !== 'string') {
    throw new Error('Prompt template prompt must be a string');
  }
  const prompt = value.trim();
  if (prompt.length < 1 || prompt.length > 8000) {
    throw new Error('Prompt template prompt must contain 1-8000 characters');
  }
  return prompt;
}

function parseCustomTemplate(value: unknown): PromptTemplate {
  if (
    !isRecord(value) ||
    typeof value.id !== 'string' ||
    value.id.trim().length === 0 ||
    value.category !== 'custom' ||
    value.builtIn !== false
  ) {
    throw new Error('Invalid custom prompt template');
  }

  return {
    id: value.id,
    name: validateName(value.name),
    prompt: validatePrompt(value.prompt),
    category: 'custom',
    builtIn: false,
  };
}

function parseStoredTemplates(value: unknown): PromptTemplate[] {
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.templates)) {
    throw new Error('Invalid prompt template document');
  }
  const templates = value.templates.map(parseCustomTemplate);
  if (new Set(templates.map((template) => template.id)).size !== templates.length) {
    throw new Error('Duplicate custom prompt template id');
  }
  return templates;
}

export class FilePromptTemplateStore implements PromptTemplateStore {
  private operationTail: Promise<void> = Promise.resolve();

  constructor(private readonly path: string) {}

  list(): Promise<PromptTemplate[]> {
    return this.enqueue(async () => {
      const custom = await this.readCustomTemplates();
      return [...builtInTemplates, ...custom].map(copyTemplate);
    });
  }

  async save(input: PromptTemplateInput): Promise<PromptTemplate> {
    const template: PromptTemplate = {
      id: randomUUID(),
      name: validateName(input?.name),
      prompt: validatePrompt(input?.prompt),
      category: 'custom',
      builtIn: false,
    };

    return this.enqueue(async () => {
      const custom = await this.readCustomTemplates();
      custom.push(template);
      await this.writeCustomTemplates(custom);
      return copyTemplate(template);
    });
  }

  delete(id: string): Promise<void> {
    if (typeof id !== 'string' || id.trim().length === 0) {
      return Promise.reject(new Error('Prompt template id is required'));
    }
    if (builtInTemplates.some((template) => template.id === id)) {
      return Promise.reject(new Error('Cannot delete built-in prompt templates'));
    }

    return this.enqueue(async () => {
      const custom = await this.readCustomTemplates();
      const remaining = custom.filter((template) => template.id !== id);
      if (remaining.length === custom.length) {
        throw new Error(`Prompt template not found: ${id}`);
      }
      await this.writeCustomTemplates(remaining);
    });
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.operationTail.then(operation);
    this.operationTail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async readCustomTemplates(): Promise<PromptTemplate[]> {
    let text: string;
    try {
      text = await readFile(this.path, 'utf8');
    } catch (error) {
      if (isMissingFile(error)) return [];
      throw new Error(`Unable to read prompt templates from ${this.path}`, {
        cause: error,
      });
    }

    try {
      return parseStoredTemplates(JSON.parse(text) as unknown);
    } catch (error) {
      throw new Error(
        `Unable to read prompt templates: invalid or damaged data in ${this.path}`,
        { cause: error },
      );
    }
  }

  private async writeCustomTemplates(templates: PromptTemplate[]): Promise<void> {
    const stored: StoredPromptTemplates = { version: 1, templates };
    const temporaryPath = `${this.path}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await mkdir(dirname(this.path), { recursive: true });
      await writeFile(temporaryPath, `${JSON.stringify(stored, null, 2)}\n`, 'utf8');
      await rename(temporaryPath, this.path);
    } catch (error) {
      await rm(temporaryPath, { force: true }).catch(() => undefined);
      throw new Error(`Unable to write prompt templates to ${this.path}`, {
        cause: error,
      });
    }
  }
}
