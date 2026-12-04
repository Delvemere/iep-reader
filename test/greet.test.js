'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { greet } = require('../src/greet.js');

test('greet says hello to the given name', () => {
  assert.equal(greet('Delvemere'), 'Hello, Delvemere!');
});
