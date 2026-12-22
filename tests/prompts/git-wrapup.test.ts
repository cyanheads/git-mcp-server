/**
 * @fileoverview Tests for the `git_wrapup` prompt definition and read-only mode
 * prompt gating via `getPromptDefinitions`.
 * @module tests/prompts/git-wrapup.test
 */

import { isCompletable, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { describe, expect, it } from 'vitest';
import { gitWrapupPrompt } from '@/mcp-server/prompts/definitions/git-wrapup.prompt.js';
import { getPromptDefinitions } from '@/mcp-server/prompts/definitions/index.js';

type PromptMsg = Awaited<ReturnType<typeof gitWrapupPrompt.generate>>[number];

function messageText(msg: PromptMsg): string {
  return msg.content.type === 'text' ? msg.content.text : '';
}

describe('gitWrapupPrompt', () => {
  it('generates full wrap-up guidance with default args including tag step and CHANGELOG.md', async () => {
    const args = gitWrapupPrompt.args?.parse({}) ?? {};
    const messages = await gitWrapupPrompt.generate(args);

    expect(messages).toHaveLength(1);
    const first = messages[0];
    expect(first?.role).toBe('user');
    const text = first ? messageText(first) : '';

    expect(text).toContain('`git_wrapup_instructions`');
    expect(text).not.toContain('createTag: false');
    expect(text).toContain('CHANGELOG.md');
    expect(text).toContain('Tag the Release');
    expect(text).toContain('git_tag');
    expect(text).toContain('git_diff');
    expect(text).toContain('git_commit');
    expect(text).toContain('git_status');
  });

  it('omits the tag step and passes createTag: false when createTag is "false"', async () => {
    const args = gitWrapupPrompt.args?.parse({ createTag: 'false' }) ?? {};
    const messages = await gitWrapupPrompt.generate(args);

    expect(messages).toHaveLength(1);
    const text = messages[0] ? messageText(messages[0]) : '';

    expect(text).toContain('`git_wrapup_instructions` with `createTag: false`');
    expect(text).not.toContain('Tag the Release');
    expect(text).not.toContain('git_tag');
  });

  const promptFor = async (createTag: string): Promise<string> => {
    const args = gitWrapupPrompt.args?.parse({ createTag }) ?? {};
    const [message] = await gitWrapupPrompt.generate(args);
    return message ? messageText(message) : '';
  };

  it.each(['False', 'FALSE', 'no', 'No', '0', 'off', 'n', 'disabled', ' false '])(
    'leaves the tag step out for createTag %j',
    async (createTag) => {
      const text = await promptFor(createTag);
      expect(text).toContain('`git_wrapup_instructions` with `createTag: false`');
      expect(text).not.toContain('Tag the Release');
    },
  );

  it.each(['true', 'True', 'yes', '1', 'on', ' TRUE ', '', '   '])(
    'includes the tag step for createTag %j',
    async (createTag) => {
      const text = await promptFor(createTag);
      expect(text).toContain('7. **Tag the Release**');
      expect(text).not.toContain('createTag: false');
    },
  );

  it.each(['maybe', 'false please', '2', 'nope'])(
    'rejects createTag %j with a message naming true and false',
    async (createTag) => {
      const error = await promptFor(createTag).then(
        () => undefined,
        (err: unknown) => err,
      );
      expect(error).toBeInstanceOf(McpError);
      expect(error).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        message: `createTag ${JSON.stringify(createTag)} is not a yes-or-no value: pass "true" to include the release tag step or "false" to leave it out.`,
      });
    },
  );

  it('still advertises createTag as an optional, completable string', () => {
    const args = gitWrapupPrompt.args;
    if (args === undefined) throw new Error('git_wrapup declares no args');
    const schema = z.toJSONSchema(args);
    expect(schema).toMatchObject({ properties: { createTag: { type: 'string' } } });
    expect(schema.required ?? []).not.toContain('createTag');
    expect(isCompletable(args.shape.createTag.unwrap())).toBe(true);
  });

  it('incorporates a custom changelogPath and trims blank changelogPath back to CHANGELOG.md', async () => {
    const customArgs = gitWrapupPrompt.args?.parse({ changelogPath: 'docs/CHANGES.md' }) ?? {};
    const customMessages = await gitWrapupPrompt.generate(customArgs);
    const customText = customMessages[0] ? messageText(customMessages[0]) : '';
    expect(customText).toContain('`docs/CHANGES.md`');
    expect(customText).not.toContain('`CHANGELOG.md`');

    const blankArgs = gitWrapupPrompt.args?.parse({ changelogPath: '   ' }) ?? {};
    const blankMessages = await gitWrapupPrompt.generate(blankArgs);
    const blankText = blankMessages[0] ? messageText(blankMessages[0]) : '';
    expect(blankText).toContain('`CHANGELOG.md`');
  });

  it('excludes git_wrapup from getPromptDefinitions when readOnly is true and includes it when false', () => {
    expect(getPromptDefinitions(true)).toEqual([]);
    const writablePrompts = getPromptDefinitions(false);
    expect(writablePrompts).toHaveLength(1);
    expect(writablePrompts[0]?.name).toBe('git_wrapup');
  });
});
