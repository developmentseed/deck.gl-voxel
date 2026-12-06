import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createOpacityRangeTable, getScalarBoundsLayout } from '../dist/volume/acceleration.js';

test('hierarchy pads odd block counts and accounts for every 3D mip', () => {
  assert.deepEqual(getScalarBoundsLayout([1, 1, 1]), {
    dimensions: [1, 1, 1],
    mipLevels: 1,
    byteLength: 16,
  });
  assert.deepEqual(getScalarBoundsLayout([17, 9, 1]), {
    dimensions: [4, 2, 1],
    mipLevels: 3,
    byteLength: 176,
  });
});

test('two alpha lookups cover every interval, including isolated opacity peaks', () => {
  for (const width of [2, 3, 7, 16, 65, 256]) {
    const transfer = new Uint8Array(width * 4);

    for (let index = 0; index < width; index++) {
      transfer[index * 4 + 3] = index % 7 === 3 ? 255 : index % 3 === 0 ? 17 : 0;
    }

    const { values, height } = createOpacityRangeTable(transfer);
    assert.equal(values.length, width * height);

    for (let low = 0; low < width; low++) {
      for (let high = low; high < width; high++) {
        const level = Math.floor(Math.log2(high - low + 1));
        const maximum = Math.max(
          values[level * width + low],
          values[level * width + high - 2 ** level + 1],
        );
        let expected = 0;

        for (let index = low; index <= high; index++) {
          expected = Math.max(expected, transfer[index * 4 + 3]);
        }

        assert.equal(maximum, expected, `${width}: [${low}, ${high}]`);
      }
    }
  }
});
