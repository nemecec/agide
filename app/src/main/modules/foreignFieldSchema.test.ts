import { expect, it } from 'vitest';
import { schemaFields, unclassified } from './foreignFieldSchema';

it('finds fields through references, intersections, alternatives, arrays and records', () => {
  const schema = { $defs: { recipient: { type: 'object', properties: { recipientKey: { type: 'string' } } } }, type: 'object', properties: {
    nested: { allOf: [{ $ref: '#/$defs/recipient' }] },
    alternatives: { anyOf: [{ $ref: '#/$defs/recipient' }, { type: 'null' }] },
    list: { type: 'array', items: { $ref: '#/$defs/recipient' } },
    records: { type: 'object', additionalProperties: { $ref: '#/$defs/recipient' } },
    payload: { type: 'object', additionalProperties: true },
  } };
  expect([...schemaFields(schema).keys()].sort()).toEqual(['nested', 'nested.recipientKey', 'alternatives', 'alternatives.recipientKey', 'list', 'list[]', 'list[].recipientKey', 'records', 'records{}', 'records{}.recipientKey', 'payload', 'payload{}'].sort());
});
it('requires a classification for an unfamiliar field name and a reason for a free record', () => {
  expect(unclassified({ properties: { recipientKey: { type: 'string' } } }, {})).toEqual(['recipientKey']);
  const schema = { properties: { payload: { type: 'object', additionalProperties: true } } };
  expect(unclassified(schema, { payload: 'value', 'payload{}': 'value' })).toEqual(['payload{}']);
  expect(unclassified(schema, { payload: 'value', 'payload{}': { record: 'payload is parsed by the selected tool schema' } })).toEqual([]);
});
