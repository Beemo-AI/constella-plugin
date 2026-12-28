// `constella setup` reads the person's opencode.json / opencode.jsonc and writes it back.
// It must not change a string value while reading, and must not rewrite a file it has nothing to add to.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { parseJsonc, setUpOpenCode } from '../scripts/lib/tools.mjs';
import { cleanEnv, removeDir, tempDir } from './helpers.mjs';

test('parseJsonc', async (t) => {
  await t.test('leaves a comma before } or ] inside a string as it is', () => {
    const text = '{ "a": "keep [x, y, ] and {z, }", "b": ", ]", "c": ",\\n}" }';
    assert.deepEqual(parseJsonc(text), { a: 'keep [x, y, ] and {z, }', b: ', ]', c: ',\n}' });
  });

  await t.test('knows where a string with escaped quotes ends', () => {
    assert.deepEqual(parseJsonc('{ "a": "say \\"hi\\", ]", "b": "back\\\\", "c": [1, ], }'), {
      a: 'say "hi", ]',
      b: 'back\\',
      c: [1],
    });
  });

  await t.test('still drops trailing commas and comments outside strings', () => {
    const text = `{
      // a line comment
      "plugins": ["one", "two", ], /* a block comment */
      "nested": { "list": [1, 2,
      ], },
      "url": "https://example.com/a//b", // a comment after a string with slashes
    }`;
    assert.deepEqual(parseJsonc(text), {
      plugins: ['one', 'two'],
      nested: { list: [1, 2] },
      url: 'https://example.com/a//b',
    });
  });

  await t.test('drops a trailing comma that a comment separates from its bracket', () => {
    assert.deepEqual(parseJsonc('{ "a": [1, /* last */ ], "b": 2, // end\n }'), { a: [1], b: 2 });
  });

  await t.test('treats block comments as whitespace instead of joining JSON tokens', () => {
    assert.throws(() => parseJsonc('{ "a": 1/* comment */2 }'), SyntaxError);
    assert.throws(() => parseJsonc('{ "a": tr/* comment */ue }'), SyntaxError);
    assert.deepEqual(parseJsonc('{ "a": /* before */ 1 /* after */, "b": [/* first */ 2,] }'), { a: 1, b: [2] });
  });

  await t.test('refuses an unterminated block comment after otherwise valid JSON', () => {
    assert.throws(() => parseJsonc('{ "a": 1 } /* never closed'), SyntaxError);
  });

  await t.test('still refuses text that is not JSON', () => {
    assert.throws(() => parseJsonc('{ "a": "never closed, ] }'), SyntaxError);
    assert.throws(() => parseJsonc('{ "a": 1,, }'), SyntaxError);
  });
});

test('setup and the OpenCode config file', async (t) => {
  const dir = tempDir();
  t.after(() => removeDir(dir));
  const opencodeHome = path.join(dir, 'opencode');
  fs.mkdirSync(opencodeHome, { recursive: true });
  const file = path.join(opencodeHome, 'opencode.jsonc');
  const env = cleanEnv({ CONSTELLA_HOME: path.join(dir, 'constella'), CONSTELLA_OPENCODE_HOME: opencodeHome });

  await t.test('leaves malformed block-comment configs byte-identical', async () => {
    for (const malformed of ['{ "value": 1/* bad */2 }', '{} /* never closed']) {
      fs.writeFileSync(file, malformed);
      const result = await setUpOpenCode({ env });
      assert.equal(result.state, 'FAIL');
      assert.equal(fs.readFileSync(file, 'utf8'), malformed);
    }
  });

  await t.test('keeps string values as they were when it adds the plugin', async () => {
    fs.writeFileSync(file, `{
  // my own settings
  "instructions": "keep lists like [a, b, ] and {x, } intact",
  "plugins": ["opencode-wakatime", ],
}
`);
    assert.equal((await setUpOpenCode({ env })).state, 'ok');
    const config = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(config.instructions, 'keep lists like [a, b, ] and {x, } intact');
    assert.deepEqual(config.plugins, [
      'opencode-wakatime',
      { package: pathToFileURL(path.join(dir, 'constella', 'opencode-plugin')).href, options: { recallMode: 'hybrid' } },
    ]);
  });

  await t.test('does not rewrite the file when the plugin is already registered', async () => {
    // The person tidies the file up after the first run and adds comments of their own.
    const registered = JSON.parse(fs.readFileSync(file, 'utf8'));
    const mine = `// edited by hand after setup\n${JSON.stringify(registered, null, 4)}\n// end\n`;
    fs.writeFileSync(file, mine);

    const again = await setUpOpenCode({ env });
    assert.equal(again.state, 'ok');
    assert.equal(fs.readFileSync(file, 'utf8'), mine);
  });

  await t.test('still rewrites it when the plugin entry has to change', async () => {
    const other = cleanEnv({ CONSTELLA_HOME: path.join(dir, 'moved'), CONSTELLA_OPENCODE_HOME: opencodeHome });
    assert.equal((await setUpOpenCode({ env: other })).state, 'ok');
    const config = JSON.parse(fs.readFileSync(file, 'utf8'));
    const ours = config.plugins.filter((p) => p && typeof p === 'object');
    assert.equal(ours.length, 1);
    assert.equal(ours[0].package, pathToFileURL(path.join(dir, 'moved', 'opencode-plugin')).href);
  });
});
