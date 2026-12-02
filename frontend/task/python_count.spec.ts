import {test} from 'node:test';
import assert from 'node:assert/strict';
import {pythonCount} from './python_count';

const cases: [string, string | null, number][] = [
    ['plain calls', 'est()\nest()\nest()', 3],
    ['import then calls on lines', 'import math\nest()\nest()\nest()', 3],
    ['import then calls on same line', 'import math; est(); est(); est()', 3],
    ['code before import on same line', 'x = 1; import math; est(); est(); est()', 6],
    ['from import star', 'from robot import *\nest()', 1],
    ['from import star then calls', 'from robot import *; est(); est()', 2],
    ['from import star no space', 'from robot import*\nest()', 1],
    ['from import parens', 'from x import (a, b)\nest()', 1],
    ['from import multiline parens', 'from x import (a,\n  b)\nest()', 1],
    ['from import aliases', 'from x import a as b, c\nest()', 1],
    ['import dotted aliases', 'import os.path as p, sys\nest()', 1],
    ['from import star with comment', 'from robot import *  # c\nest()', 1],
    ['identifier starting with import', 'x = 1\nimportant = 2', 6],
    ['relative import dot', 'from . import x; est()', 1],
    ['relative import dotted', 'from ..m import a; est()', 1],
    ['null', null, 0],
];

for (const [name, code, expected] of cases) {
    test(name, () => {
        assert.equal(pythonCount(code), expected);
    });
}

test('no catastrophic backtracking', () => {
    const start = Date.now();
    pythonCount('from' + '.'.repeat(80000));
    assert.ok(Date.now() - start < 2000);
});
