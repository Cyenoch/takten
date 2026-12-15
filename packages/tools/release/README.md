# @takten/release

Keeps what is needed to understand a release later, and hands mini games to the hosts' official tools. The commands are part of the `takten` CLI.

| Command                                                                                                           | What it does                                                                                            |
| ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `takten release [dir] --target web\|wechat\|douyin [--archive folder]`                                            | Builds to `dist/<target>` and archives the build.                                                       |
| `engine symbolicate <archive> [file]`                                                                             | Replaces positions such as `game.js:1:2345` in a text by source lines. Reads standard input by default. |
| `takten preview [dir] --target wechat\|douyin [--qrcode file]`                                                    | Sends the last build to the host and saves a QR code for phones.                                        |
| `takten upload [dir] --target wechat\|douyin --version 1.2.3 [--description text] [--robot 1] [--archive folder]` | Uploads the last release as a development version. Nothing else uploads, and no build does.             |

## Archives

`<project>/releases/<target>-<build id>-<hash>/`, or the folder in `--archive`. An existing archive is never changed, except for receipts of uploads:

| File                  | Content                                                                                                                                                                                   |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `manifest.json`       | Every file with size and SHA-256, the Git commit, the build id, npm packages with licences. For [remote subpackages](../cli/README.md#from-your-own-server) also the files on the server. |
| `maps/`               | Source maps. They are never in the folder that is uploaded.                                                                                                                               |
| `licenses.txt`        | The same text as in the game, see below.                                                                                                                                                  |
| `project.config.json` | The staged mini-game host config, compared during `takten upload`.                                                                                                                        |
| `uploads/`            | One receipt per upload.                                                                                                                                                                   |

The folder is not in `dist`, because people delete that at any time. Ignore it in Git (new projects do), and back up the archives of published versions: without them, crashes of those versions cannot be read.

`commit.dirty` in the manifest is true if any file of the repository was changed or new, so the commit alone is not the release. The game knows its build id as `import.meta.env.BUILD_ID`; put it into error reports to find the archive.

`takten upload` only accepts a build whose files match an archive by SHA-256, and only if the server has all files of its remote subpackages. It downloads them to compare their content. `project.config.json` is compared field-by-field against the archived copy: only fields on that target's allowlist (`appid`, which is checked separately against `takten.json`, `projectname`, `description`, and DevTools-only editor/simulator/preview settings proven in the pinned packager not to affect the uploaded package) may differ. Any other added, removed or changed field stops the upload with an error naming the field and the file.

## Licences

Most licences ask for their text in every copy, so every build has a `licenses.txt` next to `index.html` or `game.js`. `takten release` prints its size. A game can show it on a page of its own, also in `takten dev`:

```ts
const text = await platform.fetchText("licenses.txt");
```

- npm packages with code in the game. The list comes from the bundler's metafile, so packages that are imported without being used are not in it.
- Code the engine ported: all of `THIRD_PARTY_NOTICES.md`.
- Assets, as far as the project names their licence in `takten.json` (`takten.json` accepts JSONC comments `//` / `/* */` and trailing commas).

```json
"licenses": {
  "packages": { "some-package": "licenses/some-package.txt" },
  "assets": [{ "include": ["fonts/**"], "file": "licenses/OFL.txt" }]
}
```

`packages` adds a text to a package, e.g. to one that has none. A package in the game without a licence text, and a font without a licence, are warnings in `takten build` and errors in `takten release`. Other assets are not checked.

Unverified: whether WeChat or Douyin accept the notice in another place than the package. No official page that says so was found in December 2026, so it stays in the package and counts towards its size.

## Hosts

Both need Node.js and `targets.<host>.appid` in `takten.json`. The official packages bring hundreds of others, so a project installs the one it needs itself:

| Host   | Package                                                                                         | Login                                                                                                        |
| ------ | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| WeChat | [`miniprogram-ci`](https://developers.weixin.qq.com/minigame/dev/devtools/ci.html) 2.1.31 (MIT) | The upload key: `WECHAT_UPLOAD_KEY_FILE` with the path of its file, or `WECHAT_UPLOAD_KEY` with its content. |
| Douyin | [`tt-minigame-ide-cli`](https://www.npmjs.com/package/tt-minigame-ide-cli) 2.1.2 (ISC)          | A person runs `tmg login` once; the package keeps the session.                                               |

- The key goes to the package through standard input, never through arguments or the environment, and is removed from all output and errors.
- WeChat also accepts uploads only from IP addresses on the list in the game's development settings, unless the list is turned off.
- A run that fails, ends without a result or takes longer than 10 minutes is an error. After a timeout, look at the host's site before trying again: the version may have arrived. Programs that the package started are ended with it.

The tests use stand-ins for both packages. The real ones have not been run yet; the next section is for the first person who does.

## The first time with real accounts

Use a test game, not one with players: `upload` replaces the development version of the robot (WeChat) or of the account (Douyin). It never submits anything for review. Write down what happens at each "Check"; nobody has seen it yet.

### WeChat

1. On [mp.weixin.qq.com](https://mp.weixin.qq.com), as an administrator of the game: Development Management → Development Settings → Mini Program Code Upload. Generate the upload key and save the file outside of the repository, e.g. `~/keys/private.wx….key`. Add the public IP address of your computer to the IP whitelist.
2. In `takten.json`: `"targets": { "wechat": { "appid": "wx…" } }`. Commit, so that the manifest is not `dirty`.
3. In the project folder: `bun add --dev --exact miniprogram-ci@2.1.31`, and `node --version` shows 16.1 or later.
4. `export WECHAT_UPLOAD_KEY_FILE=~/keys/private.wx….key`
5. `takten release --target wechat`. Check: the sizes, no warning about licences or uncommitted changes, and a new folder in `releases/`.
6. `takten preview --target wechat`. Check: it prints `QR code: …/dist/preview-wechat.jpg` and package sizes. Compare these with the sizes of step 5: they show whether WeChat counts M as 1,000,000 or 1,048,576 bytes, and what it adds.
7. Scan the code with an account that is a member of the game. Check: the game starts, text and sounds are there, and `licenses.txt` can be read if the game has a page for it.
8. `takten upload --target wechat --version 0.0.1 --description "first try"`. Check: it prints `uploaded 0.0.1 to wechat` and a `receipt`; the site shows the version under Version Management → Development Version with robot 1.
9. Search for the key, which must be nowhere: `grep -r "PRIVATE KEY" releases dist`. Look through the output in the terminal as well.
10. Wrong on purpose, with `WECHAT_UPLOAD_KEY=wrong`: the command has to end with an error and code 1, and without a receipt.

### Douyin

1. Create a test game on [developer.open-douyin.com](https://developer.open-douyin.com) and set `targets.douyin.appid` in `takten.json` (`tt…`).
2. In the project folder: `bun add --dev --exact tt-minigame-ide-cli@2.1.2`
3. `bunx tmg login -m` (phone number) or `bunx tmg login -e` (email), and answer its questions yourself. Do not use `tmg login-e <email> <password>`: the password would be in the history of the shell.
4. `takten release --target douyin`, then `takten preview --target douyin`. Check: `dist/preview-douyin.png` exists and an address is printed. Scan it with the Douyin app.
5. `takten upload --target douyin --version 0.0.1 --description "first try"`. Check: the receipt, and the version on the site.
6. `bunx tmg logout`, then upload again: it has to fail with an error, and must not wait for input.

### On a phone, with both

1. Throw an error in a test build on purpose, copy the stack from the host's error log or vConsole, and run `engine symbolicate releases/<archive> stack.txt`. Check: the source line is right. If it is off by a constant number of lines or columns, the host adds code in front of `game.js`; report the number.
2. Play a looped sound for a minute, once as an effect and once as music. Check: no gap and no click where it starts again.
3. Show Chinese text in a subset font, on iOS and Android.
