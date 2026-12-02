/*
pythonCount: returns number of Blockly blocks corresponding to some Python code.

Patterns are stored in pythonCountPatterns, tried in the order of the list;
block: false means a pattern doesn't count towards the block number if matched.

Codecast note: this module comes from https://github.com/France-ioi/bebras-modules/blob/master/pemFioi/pythonCount-1.0.js
Changed from upstream for #755: the import patterns now match only the import statement itself,
not the rest of the line. This module must stay import-free so it can be loaded in plain Node.
*/

const PY_ALIASED_NAME = String.raw`\w+(?:\s+as\s+\w+)?`;
const PY_ALIASED_DOTTED = String.raw`[\w.]+(?:\s+as\s+\w+)?`;
const PY_IMPORT_LIST = `${PY_ALIASED_NAME}(?:\\s*,\\s*${PY_ALIASED_NAME})*`;

const pythonCountPatterns = [
    // Comments
    {pattern: /^#[^\n\r]+/, block: false},

    // Special syntax
    // from robot import * | from x import (a, b,) | from .m import a as b, c
    {pattern: new RegExp(String.raw`^from\s+[\w.]+\s+import(?:\s*\*|\s*\(\s*` + PY_IMPORT_LIST + String.raw`\s*,?\s*\)|\s+` + PY_IMPORT_LIST + ')'), block: false},
    // import x, y.z as w
    {pattern: new RegExp(String.raw`^import\s+` + PY_ALIASED_DOTTED + String.raw`(?:\s*,\s*` + PY_ALIASED_DOTTED + ')*'), block: false},
    {pattern: /^for\s+\w+\s+in\s+range/, block: false}, // for i in range(5): is only one block; it's a bit tricky
    {pattern: /^def\s[^:]+:/, block: true}, // function definition header counts as one block

    {pattern: /^\d+\.\d*/, block: true},
    {pattern: /^\w+/, block: true},

    // Strings
    {pattern: /^'''(?:[^\\']|\\.|'[^']|'[^'])*'''/, block: true},
    {pattern: /^'(?:[^\\']|\\.)*'/, block: true},
    {pattern: /^"""(?:[^\\"]|\\.|"[^"]|""[^"])*"""/, block: true},
    {pattern: /^"(?:[^\\"]|\\.)*"/, block: true},

    // Operators
    {pattern: /^[+*\/%=!<>&|^~]+/, block: true},

    // Separators
    {pattern: /^[\s\(\),:]+/, block: false}
];

export function pythonCount(text: string | null): number {
    if (null === text) {
        return 0;
    }

    let remainingText = text;
    let nbBlocks = 0;
    while (remainingText != '') {
        let found = false;
        for (let i = 0; i < pythonCountPatterns.length; i++) {
            let patternInfo = pythonCountPatterns[i];
            let match = patternInfo.pattern.exec(remainingText);
            if (match) {
                if (patternInfo.block) {
                    nbBlocks += 1;
                }
                remainingText = remainingText.substring(match[0].length);
                found = true;
                break;
            }
        }
        if (!found) {
            remainingText = remainingText.substring(1);
        }
    }
    return nbBlocks;
}
