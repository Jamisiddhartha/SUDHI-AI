# Sudhi AI for Windows

Run the versioned setup executable in the release directory once. Open Sudhi AI from Start or the desktop. Windows Settings lists the uninstaller. The installed app keeps its database credential in an OS-encrypted file under the current user's application data. On first use connect to the existing PostgreSQL database, then configure the provider CLIs, Git and a browser in Connections.

## Building a release

Install the locked npm dependencies and NSIS 3 on the build machine. Put makensis.exe on PATH or set SUDHI_NSIS_EXE to its absolute path. Run npm run package:win. The installer and its SHA-256 digest are written to release/. The package contains Electron, compiled application assets, migrations and the production dependency tree.

For a signed distribution, configure SUDHI_SIGN_CERT_SHA1 for a certificate in the Windows signing store, SUDHI_TIMESTAMP_URL for an HTTPS timestamp service, and SUDHI_REQUIRE_SIGNATURE=1. Supply signtool.exe on PATH or set SUDHI_SIGNTOOL. Private signing keys stay in the signing store.
