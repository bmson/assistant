import { fileURLToPath } from 'node:url';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { describe, expect, it } from 'vitest';
import {
  type AppliedMigrationTailRow,
  assertCompatibleOwnerEditorMigrationTail,
  type MigrationTailMetadata,
} from './migration-tail-guard.js';

const expected: MigrationTailMetadata[] = [
  {
    folderMillis: 1_792_966_293_267,
    hash: '631bc32012855cdb76f5f64a64fed1f4f3071afa616a6447833b10115270973e',
  },
  {
    folderMillis: 1_792_974_848_505,
    hash: '47b833824d64635a1cb82f30403be575053150aaecd24a2bb03681820a36f9e3',
  },
  {
    folderMillis: 1_793_040_000_000,
    hash: 'cae24837bad4b9643b9f191bb3320f9f15338bdfb6e56356beff6cf9fb2a0610',
  },
  {
    folderMillis: 1_793_211_324_481,
    hash: '405665b0cfe4181160c973e464b36fa9841a0d3df24c5c8006d99b8758142917',
  },
  {
    folderMillis: 1_793_555_900_804,
    hash: '498e12eea762a5e9eed316fdacd55a33ce28786d0648a4797b74b8c97b1def5a',
  },
  {
    folderMillis: 1_793_798_375_365,
    hash: '6aff8c66332d7bfb49578fc8b7fb0c18d6df5312e067d76e71f5e6415ca97c31',
  },
  {
    folderMillis: 1_794_697_200_000,
    hash: 'fa8c2faf893d72c5c925d0ced4d4161c2128b9ec2bccebff99c1b389008841cf',
  },
  {
    folderMillis: 1_794_765_054_109,
    hash: '6b319e02cd34458a4fdd6137f11d8a4d0bded4a955e904657d66f0cbe72797f4',
  },
  {
    folderMillis: 1_795_023_841_106,
    hash: 'e43420d5b6b4ab8ca0b90404718db314a90fdb13196b05bde0918c855d0f65d3',
  },
  {
    folderMillis: 1795053032784,
    hash: 'b5009dc3e813daad969187df0e759ca6a196ae56691b1afa5819f862be916da0',
  },
  {
    folderMillis: 1795054997248,
    hash: '01b3fe3fb8dff09c1f28a170ceb7fb24fca9448b9613e6c0ef58830738c86172',
  },
  {
    folderMillis: 1795055402677,
    hash: '96d4885c5b0b622079b2e4bb78d5d7b6969518fb14dae8485c653b3506d9f30b',
  },
  {
    folderMillis: 1795126823025,
    hash: 'f7a937e2cde1800ee035b19a6ecc799e790b62631d77e7027430b3523de5d267',
  },
  {
    folderMillis: 1795128160098,
    hash: '94ff304e909bbf7f077a53c49c7611accc5b1a2ee6fd864e06ea8b76897d04d7',
  },
  {
    folderMillis: 1795129102426,
    hash: '4f70d3d8cc3f973504a0edebbe58ff34343b46cd05c17b585e4d75d178631511',
  },
  {
    folderMillis: 1795146319726,
    hash: 'cb3c08c4916d391b9cde8a8e54b49a021106c9fa925cfbc2422762f8fc726ece',
  },
  {
    folderMillis: 1795711047896,
    hash: '676b1049e2e167c5213fa062018282f261922be2b4d6261fdd55d40a4d831eb8',
  },
  {
    folderMillis: 1795713930481,
    hash: '56010d0978ec64d15d54f6ef70ce3fd1e18932c95376c933a082265837f9e4f7',
  },
  {
    folderMillis: 1795717725181,
    hash: '3de6874868e0c2ccd2f6f699b65dec63d15c00205a9eed3460ed7e74e35e17d5',
  },
  {
    folderMillis: 1795719075266,
    hash: 'da4c673462cd000abfc387a60774870e91c1d8adb21a2c5149ca14ac2fb0749d',
  },
  {
    folderMillis: 1795720739402,
    hash: '31b6db0a103729d278dc14fce48c66ebb4a0c98f43cb58946534eda5467d587b',
  },
  {
    folderMillis: 1795748687154,
    hash: '6ae218468f39523cb9081d2e5d553a5d5a67e48e470897f9b7020e4ff5362ab4',
  },
  {
    folderMillis: 1795749565065,
    hash: 'd39f313f6fd29ab38138a23d0cfe71a545dff6d86343fd08f22cc6e57a4094ad',
  },
  {
    folderMillis: 1795753810167,
    hash: '4df4b8ac44b5075af58a53c5b6af193ff475f45e18773c432c2fa5a00a083127',
  },
  {
    folderMillis: 1795755321865,
    hash: 'efa0ad11fb096da78472d962e1447b45f6e9559971c6786566382dec8401eed7',
  },
  {
    folderMillis: 1795760031103,
    hash: '6046672659e20fdd67a622a6405fbfdfc6c9611cf16abed2bb6d0aa00a4fdca9',
  },
  {
    folderMillis: 1795763903698,
    hash: 'f57fc7d44df2707ca08b5ce99f3e0ec574722bde3ec685df50f90cd877a88b4f',
  },
  {
    folderMillis: 1795768399035,
    hash: 'd2a0bed198116af1eb1768a2013370a56228624673e6b7b7db10237067be9c6e',
  },
  {
    folderMillis: 1795772937420,
    hash: '55c893f92e04bf8d80aca21a4d031b6bc35a6cb7f08799843132810a1ff4e1aa',
  },
  {
    folderMillis: 1795774301743,
    hash: '6698cebcbdcfd80641ef0be8d3e4fa9416886ce87e42615375336cb635745000',
  },
  {
    folderMillis: 1795776343960,
    hash: '79cd2a82a74dbe2199fafb0efcafce612df35eb03d7e86533a5b017449357925',
  },
  {
    folderMillis: 1795778303562,
    hash: '0c94c7d2433155a2264f5195fda3bae883fe3e762a26906d5f0dbf607bc10887',
  },
  {
    folderMillis: 1795778760983,
    hash: '3688f0148f33803e69c6d45a063c76e58dea346da644df64923ee3f6846983d0',
  },
  {
    folderMillis: 1795784399726,
    hash: '9fb98398bef56dde80ca41395f2d843ec559d41cadd333df37cd326ddba5adc8',
  },
  {
    folderMillis: 1795786926166,
    hash: '5bc4591f6a206db2a91bb84a59326db418a5951188ec711ccc9e84258dccf72f',
  },
  {
    folderMillis: 1795810150899,
    hash: '8abcb4ab072c94f51af8647dab95b6b1561608159dc4e2f7066f9f818634d7e9',
  },
  {
    folderMillis: 1796200181812,
    hash: '6719b0785e074c712847d9c04993a3551aa3f467b1405bb26b2c3ea3e42f274b',
  },
  {
    folderMillis: 1796201431578,
    hash: 'ad5c1f19be44eb5b16156ae181be4a4cdb6cd0cca3344b270105d00618ba2f3a',
  },
  {
    folderMillis: 1796203787494,
    hash: '4b2c0ac68eec288873da170ec8fea48ce94367823e4d03b16e8a3f4eaadccd15',
  },
  {
    folderMillis: 1796242571362,
    hash: 'b76ccf5ad4a077ebb41d656688be13ddf9341ec45da3d4980913eee723efe1ec',
  },
  {
    folderMillis: 1796244034705,
    hash: '856ccb494da765438de3b8f9a79efad65ef6fb05657fb99414d51a8829d2074b',
  },
  {
    folderMillis: 1796244034706,
    hash: 'd052825b6c3f19b4182950afcaace9f03898eadf2442b832f8329fe2f501cde2',
  },
  {
    folderMillis: 1796331270344,
    hash: '70515ef842f59110d8946f9f819479820c80ee826569209fca49c3644481326b',
  },
  {
    folderMillis: 1796331794296,
    hash: '59a1948a974b46f484279dbf3580d3728e56acc77333b149af80bd7dad2dd9c7',
  },
  {
    folderMillis: 1796334658245,
    hash: 'ea92f5b19626fdce96abd4a53bf80f3cba604e42f73923ce1f1abd5e319a1f89',
  },
  {
    folderMillis: 1796334658246,
    hash: 'e05e7ad6bc4fb88549601c331190fbdacc1ba820495ac51475bf4e70df70f5c0',
  },
  {
    folderMillis: 1796334658247,
    hash: 'cef0db7112d4dee9020d13d52af5347e75f3cd6ddea353bc67b2db853c04f1f1',
  },
  {
    folderMillis: 1796334658248,
    hash: '2db9e0894262a1e358e15d049a0b105b072d73f481eec51b30d03d2a5d2cca11',
  },
];
const applied = (count: number): AppliedMigrationTailRow[] =>
  expected.slice(0, count).map((migration) => ({
    hash: migration.hash,
    createdAt: String(migration.folderMillis),
  }));

describe('owner-editor migration tail guard', () => {
  it('binds the expected tail to the actual reviewed SQL bytes and journal timestamps', () => {
    const shipped = readMigrationFiles({
      migrationsFolder: fileURLToPath(new URL('../drizzle/', import.meta.url)),
    })
      .slice(130)
      .map(({ hash, folderMillis }) => ({ hash, folderMillis }));
    expect(shipped).toEqual(expected);
  });

  it.each(Array.from({ length: expected.length + 1 }, (_, count) => count))(
    'accepts canonical strict prefix length %i',
    (count) => {
      expect(() =>
        assertCompatibleOwnerEditorMigrationTail(expected, applied(count)),
      ).not.toThrow();
    },
  );

  it('rejects the standalone B2 migration at the C1 ordinal', () => {
    expect(() =>
      assertCompatibleOwnerEditorMigrationTail(expected, [
        ...applied(12),
        {
          hash: '94ff304e909bbf7f077a53c49c7611accc5b1a2ee6fd864e06ea8b76897d04d7',
          createdAt: '1795127468858',
        },
      ]),
    ).toThrow('Incompatible owner-editor migration ledger.');
  });

  it('rejects the historical contact-only 0131 watermark', () => {
    expect(() =>
      assertCompatibleOwnerEditorMigrationTail(expected, [
        applied(1)[0]!,
        { hash: expected[2]!.hash, createdAt: String(expected[2]!.folderMillis) },
      ]),
    ).toThrow('Incompatible owner-editor migration ledger.');
  });

  it('rejects hash/time mismatch, duplicate, future-extra, null and malformed rows', () => {
    const invalid: AppliedMigrationTailRow[][] = [
      [{ hash: 'a'.repeat(64), createdAt: String(expected[0]!.folderMillis) }],
      [{ hash: expected[0]!.hash, createdAt: String(expected[0]!.folderMillis + 1) }],
      [applied(1)[0]!, applied(1)[0]!],
      [...applied(9), { hash: 'b'.repeat(64), createdAt: String(expected[8]!.folderMillis + 1) }],
      [{ hash: expected[0]!.hash, createdAt: null }],
      [{ hash: 'not-a-hash', createdAt: 'not-a-time' }],
    ];
    for (const rows of invalid)
      expect(() => assertCompatibleOwnerEditorMigrationTail(expected, rows)).toThrow(
        'Incompatible owner-editor migration ledger.',
      );
  });

  it('requires all shipped tail entries for post-migration readback', () => {
    for (let count = 0; count < expected.length; count++) {
      expect(() =>
        assertCompatibleOwnerEditorMigrationTail(expected, applied(count), true),
      ).toThrow('Incompatible owner-editor migration ledger.');
    }
    expect(() =>
      assertCompatibleOwnerEditorMigrationTail(expected, applied(expected.length), true),
    ).not.toThrow();
  });

  it('rejects the pre-amendment 0133 hash even when its timestamp matches', () => {
    const generatedBeforeReview =
      'c1fd4afc945f1c9379c4979e375dc1a1e68c936ad920553e1084bf2106cdb67d';
    const divergentApplied: AppliedMigrationTailRow[] = [
      ...applied(3),
      {
        hash: generatedBeforeReview,
        createdAt: String(expected[3]!.folderMillis),
      },
    ];

    expect(() =>
      assertCompatibleOwnerEditorMigrationTail(expected, divergentApplied, true),
    ).toThrow('Incompatible owner-editor migration ledger.');
  });

  it('rejects a reviewed 0133 hash recorded at the wrong timestamp', () => {
    expect(() =>
      assertCompatibleOwnerEditorMigrationTail(expected, [
        ...applied(3),
        {
          hash: expected[3]!.hash,
          createdAt: String(expected[3]!.folderMillis + 1),
        },
      ]),
    ).toThrow('Incompatible owner-editor migration ledger.');
  });

  it('rejects a 0133 ledger row that skips contact-authority 0132', () => {
    expect(() =>
      assertCompatibleOwnerEditorMigrationTail(expected, [
        ...applied(2),
        {
          hash: expected[3]!.hash,
          createdAt: String(expected[3]!.folderMillis),
        },
      ]),
    ).toThrow('Incompatible owner-editor migration ledger.');
  });

  it('rejects an extra ledger row after the reviewed 0138 tail', () => {
    expect(() =>
      assertCompatibleOwnerEditorMigrationTail(expected, [
        ...applied(9),
        {
          hash: 'b'.repeat(64),
          createdAt: String(expected[8]!.folderMillis + 1),
        },
      ]),
    ).toThrow('Incompatible owner-editor migration ledger.');
  });
});
