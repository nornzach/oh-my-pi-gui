# Korean interface localization

Korean extends the existing English/Russian/Chinese/Thai localization. The globe opens an explicit English / Русский / 中文 / ไทย / 한국어 menu. The preference is stored in the existing `prefs.language` and `omp.lang` keys, broadcast to every window, supported in settings export/import, and used by native menus, tray labels, notifications, settings search, and date formatting. With no explicit preference, a Korean system locale (`ko`, `ko-KR`) selects Korean.

## Translation surfaces

- `src/renderer/locales/ko.ts`: translations for all renderer English UI keys.
- `src/main/native-ko.ts`: application/browser menus, native dialogs, update errors, and tray labels.
- `src/renderer/components/settings/schema-ko.ts`: setting labels, descriptions, and section headings for the bundled Core schema.
- `src/renderer/components/settings/schema-option-ko.ts`: display labels and descriptions for enum options. Underlying option values and setting paths are unchanged.
- `src/shared/languages.ts`: supported language IDs, names, and formatting locales.
- `src/renderer/styles/global.css`: `:root[lang="ko"]` font fallback stack preferring native Korean system fonts (`Apple SD Gothic Neo`, `Malgun Gothic`) without changing CJK font priority for other locales.

User messages, model output, tool output, system instructions, code, paths, configuration identifiers, and model/provider names are not translated. Built-in starter cards and approval/revision templates are localized like the existing Chinese/Russian/Thai interfaces, preserving their intent and parameters. Unknown future strings fall back to English; update the translation before shipping them.

## Terminology

Keep protocols, acronyms, and formats in English: `MCP`, `API`, `OAuth`, `Git`, `GitHub`, `PR`, `CLI`, `TUI`, `GUI`, `RPC`, `SSH`, `SDK`, `LSP`, `URL`, `JSON`, `YAML`, `TOML`, `HTML`, `CSS`, `HTTP`, `HTTPS`, `TLS`, `SSL`, `SHA-512`, `TTFT`, `Tok/s`, `Markdown`, `KaTeX`, `Mermaid`, product/model/provider names, and theme names (`Graphite`, `Porcelain`, `Rosé Pine`, etc.).

Use consistent natural Korean terms without redundant `(English)` echoes:
- session — 세션; workspace — 워크스페이스; project — 프로젝트; provider — 제공자; model — 모델
- tool — 도구; context — 컨텍스트; token — 토큰; prompt — 프롬프트; cache — 캐시; compaction — 압축
- approval — 승인; permission — 권한; tab — 탭; sidebar — 사이드바; composer — 입력창; transcript — 대화 기록
- thinking — 사고; reasoning — 추론; agent / subagent — 에이전트 / 서브에이전트; bot — 봇; routine — 루틴
- extension / plugin / skill / hook — 확장 기능 / 플러그인 / 스킬 / 훅
- scheduled task / background job / task — 예약 작업 / 백그라운드 작업 / 작업
- branch / fork / worktree / commit / handoff — 브랜치 / 포크 / 워크트리 / 커밋 / 인계
- quota / usage / stats / dashboard — 할당량 / 사용량 / 통계 / 대시보드

Common action buttons: Save=저장, Cancel=취소, Delete=삭제, Remove=제거, Open=열기, Close=닫기, Copy=복사, Edit=편집, Search=검색, Refresh=새로고침, Upload=업로드, Download=다운로드, Export=내보내기, Import=가져오기, Rename=이름 변경, Create=생성, Add=추가, Reset=초기화, Apply=적용, Retry=재시도, Continue=계속, Confirm=확인.

Preserve interpolation variables (`{name}`), markup, newlines, commands, URLs, and code examples. English plural-suffix placeholders (`{plural}`, `{editPlural}`, `{filePlural}`) may be omitted because Korean does not inflect nouns for plurality. Preserve `…` and `—` punctuation. Enum *display labels* such as `Stable` and `Default` are prose and translated; raw enum values in RPC/configuration are identifiers and preserved.

## Validation and maintenance

Run `bunx vitest run src/renderer/locales/ko.test.ts src/renderer/lib/i18n-language.test.ts src/renderer/components/common/LangSwitcher.test.tsx src/renderer/components/settings/schema-localization.test.ts src/shared/languages.test.ts` for key/placeholder completeness, template parameters, language selection, persistence, and schema localization/search. `ko-identical.json` documents reviewed English names, acronyms, and code left untranslated; do not regenerate it automatically for new strings.

When updating Core, run `bun scripts/check-localized-schema.ts <sidecar-path>` to check the bundled schema across all supported locales. Run `bun run check`, `bun run test`, and `bun run build` before submitting changes.
