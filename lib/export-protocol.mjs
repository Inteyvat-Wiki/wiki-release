// The controller verifies candidates before any of their npm packages are
// installed. Keep its independent data protocol in sync with wiki-contracts;
// the built-server upload integration explicitly checks that they agree.
export const publishedLocales = Object.freeze([
    'zh_hans', 'zh_hant', 'de', 'en', 'es', 'fr', 'id', 'it', 'ja', 'ko', 'pt', 'ru', 'th', 'tr', 'vi',
]);

export const uploadLimits = Object.freeze({
    maxFiles: 600_000,
    maxFileBytes: 256 * 1024 ** 2,
    maxTotalBytes: 20 * 1024 ** 3,
    maxManifestBytes: 128 * 1024 ** 2,
});
