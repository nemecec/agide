import { describe, expect, it } from 'vitest';
import { PACKAGE_FLAWS, FLAW_PHASE, FLAW_REFUSALS, describeWebStoreDownloaderContract, type DownloaderHarness } from './webStoreDownloaderContract';
import { InMemoryWebStoreDownloader } from './InMemoryWebStoreDownloader';

function harness(): DownloaderHarness {
  const downloader = new InMemoryWebStoreDownloader();
  let dirs = 0;
  return {
    downloader,
    extensionId: downloader.extensionId,
    serve: (spec) => downloader.serve(spec),
    serveNoUpdate: () => downloader.serveNoUpdate(),
    stagingDir: () => `/staging/${(dirs += 1)}`,
    entries: (dir) => downloader.entries(dir),
    readText: (path) => downloader.readText(path),
    requests: () => ({ checks: downloader.checks, packages: downloader.packages }),
    close: () => undefined,
  };
}

describeWebStoreDownloaderContract('InMemoryWebStoreDownloader', harness);

describe('the folders a download stages', () => {
  const signal = new AbortController().signal;

  it('reads the files of an extracted folder, and nothing for a folder that was not extracted', async () => {
    const downloader = new InMemoryWebStoreDownloader();
    downloader.serve({ version: '2.0' });
    const update = await downloader.check(downloader.extensionId, null, signal);
    const { folder } = await downloader.download(downloader.extensionId, update!, '/staging/one', () => undefined, signal);
    expect(Object.keys(downloader.stagedFiles(folder) ?? {}).sort(), 'the extracted files').toContain('manifest.json');
    expect(downloader.stagedFiles('/staging/none/package'), 'a folder that was not extracted').toBeUndefined();
  });

  it('frees a staging directory with everything below it and leaves another directory alone', async () => {
    const downloader = new InMemoryWebStoreDownloader();
    downloader.serve({ version: '2.0' });
    const update = await downloader.check(downloader.extensionId, null, signal);
    await downloader.download(downloader.extensionId, update!, '/staging/one', () => undefined, signal);
    await downloader.download(downloader.extensionId, update!, '/staging/two', () => undefined, signal);
    downloader.removeStaged('/staging/one');
    expect(downloader.entries('/staging/one'), 'the freed directory').toEqual([]);
    expect(downloader.entries('/staging/two').length, 'the other directory').toBeGreaterThan(0);
  });
});

describe('the flaw tables', () => {
  it('give every flaw a phase and a refusal reason', () => {
    const reasons = new Set(['unexpected_answer', 'downgrade', 'host_not_allowed', 'too_large', 'timeout', 'hash_mismatch', 'not_crx3', 'bad_header', 'id_mismatch', 'developer_signature', 'webstore_signature', 'zip_rule', 'cancelled']);
    for (const flaw of PACKAGE_FLAWS) {
      expect(['check', 'download'], `${flaw} has a phase`).toContain(FLAW_PHASE[flaw]);
      expect(reasons.has(FLAW_REFUSALS[flaw]), `${flaw} has a refusal reason`).toBe(true);
    }
  });

  it('cover the refusals the test plan lists', () => {
    expect([...PACKAGE_FLAWS].sort(), 'the flaws').toEqual(
      [
        'answer_for_other_id', 'two_apps', 'oversized_answer', 'malformed_updatecheck',
        'redirect_outside_list', 'fourth_redirect', 'body_over_limit', 'slow_body', 'hash_differs',
        'no_magic', 'other_format_version', 'oversized_header', 'truncated_proof', 'repeated_signed_header',
        'crx_id_not_key_hash', 'developer_key_other_id', 'bad_developer_signature', 'missing_publisher_proof', 'bad_publisher_proof', 'publisher_key_not_parameter', 'archive_byte_changed',
        'zip_dot_dot', 'zip_leading_slash', 'zip_backslash', 'zip_link_mode', 'zip_fifo_mode', 'zip_case_clash', 'zip_local_name_differs', 'zip_encrypted', 'zip_zip64', 'zip_unknown_method', 'zip_too_many_entries', 'zip_inflates_past_size',
      ].sort(),
    );
  });
});
