# ADR-0005: Runtime and dependency pinning

- **Node 22.12+** (`.nvmrc` = 22.23.3, `engines` in package.json). The README already required 22. Several dependencies refuse to install on Node 20.
- **`@nestjs/jwt@^11` and `nodemailer@^9`** instead of the latest majors (12 and 10). The latest majors ship as ESM only. `@nestjs/jwt` 12 also targets the Nest 12 line, while this project runs Nest 11 (CommonJS). Jest on Node 22 can't `require()` ESM. Upgrade them together with the planned Nest 12 / ESM migration.
- **`argon2`** has no prebuilt binary for Intel macOS (`darwin-x64`), so it compiles from source. `pnpm.onlyBuiltDependencies: ["argon2"]` allows its install script. Building needs Xcode Command Line Tools.
- **VS Code terminals** set `ELECTRON_RUN_AS_NODE`, which can confuse native-module detection. Nothing needs changing; the native addon works either way.
- **Throttling** uses in-memory storage, which is correct for a single instance. Switch to Redis storage before running more than one API replica.
