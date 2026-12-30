# Documentation site

The published site is ten Markdown files from this repository. There is no second copy of the content, and the site adds no npm or Ruby dependencies.

| Section | Pages |
| --- | --- |
| Get Started | Overview (`README.md`), Quickstart, How AE Works |
| Guides | Daily Workflow, Supported Hosts, Migrating to ae |
| Reference | CLI Reference (`packages/ae/README.md`), Project Setup & Trust, Plans & Gates, Verification & Formal V&V |

The other files in `docs/reference/` are internal engineering contracts. They stay in the repository and are not published; links to them go to GitHub.

## How the build works

`scripts/build-docs.mjs` writes a Jekyll source directory, and GitHub Pages renders it with the layout, stylesheet and script in this directory. The builder:

- rewrites relative links: a link to another published page becomes a site link, and any other repository link points to the file on GitHub;
- replaces each file's leading `# ` heading with the title from the page table, which the layout renders above the page details;
- dates each page from the last commit that touched its source. A shallow clone has no reliable dates, so the site omits them there;
- writes the sidebar (`_data/navigation.json`), the search index (`search-index.json`) and the Markdown behind **Copy page** (`raw/`).

The repository identity and base path come from the workflow context.

To inspect the generated source, build into a new directory:

```bash
node scripts/build-docs.mjs /tmp/ae-docs
```

## Add a page

Publish a page only if someone using AE needs it. Engineering notes and test records belong in `docs/reference/` without a row in the page table.

1. Add the Markdown file. Start it with a `# ` heading that matches the sidebar label, and keep links out of headings, because heading text becomes the anchor.
2. Add a row to the matching section in `scripts/build-docs.mjs`: source, destination, permalink, sidebar label, description, and a page title if it differs from the label. The sidebar and search pick it up from there.
3. Add the source path to both `on.pull_request.paths` and `on.push.paths` in `.github/workflows/docs.yml`. CI fails if a published page is missing from either list. When you unpublish a page, remove its path from both.

## Publishing

Pull requests build a site artifact, and pushes to `main` that touch a documentation input publish automatically to GitHub Pages. To enable Pages in repository settings, select **GitHub Actions** as the source; manual publication via **workflow_dispatch** (`publish: true`) also remains available. See [GitHub's custom workflow instructions](https://docs.github.com/en/pages/getting-started-with-github-pages/using-custom-workflows-with-github-pages).

## Releasing the package

The **AE package candidate** workflow keeps the exact archive, npm integrity record and SHA-256 for each operating system. Qualify one archive, then publish those same bytes with `npm publish <archive.tgz> --access public`; do not repack between qualification and publication. Create the matching version tag and GitHub release with the same archive and checksum, and state native platform gaps. `npm view @clype/ae@<version> dist.integrity` must match the packed integrity.

Releases are automated via `.github/workflows/release.yml` (`release-please` + npm OIDC Trusted Publishing) under the MIT license for `@clype/ae`.
