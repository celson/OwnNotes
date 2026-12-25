// @vitest-environment happy-dom
import { describe, it, expect, afterEach } from 'vitest';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { Markdown } from 'tiptap-markdown';
import { NoteMention } from '../src/components/editor/noteMentionExtension.js';

let editor: Editor | null = null;

function open(content: string): Editor {
  editor?.destroy();
  editor = new Editor({
    extensions: [
      StarterKit,
      Markdown.configure({ html: false }),
      // The React chip needs a React tree; the schema and Markdown rules are what is tested here
      NoteMention.extend({ addNodeView: () => null }),
    ],
    content,
  });
  return editor;
}

function markdown(e: Editor): string {
  return (e.storage as unknown as { markdown: { getMarkdown(): string } }).markdown.getMarkdown();
}

function mentions(e: Editor): { id: string; title: string }[] {
  const found: { id: string; title: string }[] = [];
  e.state.doc.descendants((node) => {
    if (node.type.name === 'noteMention') found.push(node.attrs as { id: string; title: string });
  });
  return found;
}

function linkCount(e: Editor): number {
  let count = 0;
  e.state.doc.descendants((node) => {
    if (node.marks.some((mark) => mark.type.name === 'link')) count++;
  });
  return count;
}

afterEach(() => {
  editor?.destroy();
  editor = null;
});

describe('Note mention Markdown round trip', () => {
  it('loads [Title](#note:id) as a mention, not as an ordinary link', () => {
    const e = open('See [Roadmap](#note:note-1) today');
    expect(mentions(e)).toEqual([{ id: 'note-1', title: 'Roadmap' }]);
    expect(linkCount(e)).toBe(0);
    expect(markdown(e)).toBe('See [Roadmap](#note:note-1) today');
  });

  it.each([
    'Roadmap',
    'Plan [draft]',
    'odd ] bracket',
    'odd [ bracket',
    'back\\slash',
    'trailing\\',
    'a ` tick',
    'a <b> & "c"',
    'literal &lt; entity',
    '*stars* and _lines_',
  ])('keeps the target and title of a mention called %j after a reload', (title) => {
    const e = open('');
    e.commands.setContent({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'noteMention', attrs: { id: 'note-1', title } },
            { type: 'text', text: ' and a ' },
            { type: 'text', text: 'code', marks: [{ type: 'code' }] },
          ],
        },
      ],
    });
    const saved = markdown(e);
    const reloaded = open(saved);
    expect(mentions(reloaded)).toEqual([{ id: 'note-1', title }]);
    expect(markdown(reloaded)).toBe(saved);
  });

  it('loads titles with brackets that older versions saved without escaping', () => {
    expect(mentions(open('[Plan [v2]](#note:note-1)'))).toEqual([{ id: 'note-1', title: 'Plan [v2]' }]);
  });

  it('loads several mentions, also inside lists and bold text', () => {
    const e = open('- [One](#note:a) and [Two](#note:b)\n- **[Three](#note:c)**');
    expect(mentions(e).map((m) => m.id)).toEqual(['a', 'b', 'c']);
  });

  it('keeps [[wiki links]] and their labels working', () => {
    expect(mentions(open('[[Roadmap]] and [[Target|Label]]'))).toEqual([
      { id: '', title: 'Roadmap' },
      { id: '', title: 'Label' },
    ]);
  });

  it('leaves ordinary links, code and incomplete syntax alone', () => {
    const e = open('[Site](https://example.com) `[A](#note:a)` [B](#note:');
    expect(mentions(e)).toEqual([]);
    expect(linkCount(e)).toBe(1);
  });

  it('does not duplicate a wiki link inside the text of an ordinary link', () => {
    const e = open('[see [[Roadmap]] here](https://example.com)');
    expect(mentions(e)).toHaveLength(1);
  });
});
