module.exports = {
  // This app has its own lockfile inside the flash repository: keep Next from
  // treating the repository root as the project.
  outputFileTracingRoot: __dirname,
  rewrites() {
    return [
      { source: "/.well-known/lnurlp/:username", destination: "/api/lnurlp/:username" },
    ]
  },
}
