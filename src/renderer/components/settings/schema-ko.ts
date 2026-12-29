export const KO_GROUP_TITLES: Record<string, string> = {
	Advisor: "어드바이저",
	Agent: "에이전트",
	Approvals: "승인",
	"Auto-Learn": "자동 학습",
	"Available Tools": "사용 가능한 도구",
	Bash: "Bash",
	Beta: "베타",
	"Binary Ninja": "Binary Ninja",
	Chat: "채팅",
	Collab: "협업",
	"Commands & Skills": "명령어 및 스킬",
	Compaction: "압축",
	Composer: "입력창",
	Computer: "컴퓨터",
	Developer: "개발자",
	Disassembler: "디스어셈블러",
	"Discovery & MCP": "검색 및 MCP",
	Display: "표시",
	Editing: "편집",
	"Eval & Runtimes": "Eval 및 런타임",
	Execution: "실행",
	Experimental: "실험적 기능",
	Extensions: "확장 기능",
	Find: "찾기",
	Fireworks: "Fireworks",
	General: "일반",
	Ghidra: "Ghidra",
	Git: "Git",
	GitHub: "GitHub",
	"Grep & Browser": "Grep 및 브라우저",
	Hindsight: "Hindsight",
	"IDA Pro": "IDA Pro",
	Images: "이미지",
	Input: "입력",
	Isolation: "격리",
	LSP: "LSP",
	"Magic Keywords": "매직 키워드",
	Mnemopi: "Mnemopi",
	Modes: "모드",
	Notifications: "알림",
	"Output Limits": "출력 제한",
	Power: "전원",
	"Power (macOS)": "전원 (macOS)",
	Prewalk: "Prewalk",
	Privacy: "개인정보 보호",
	Prompt: "프롬프트",
	Protocol: "프로토콜",
	"Read Summaries": "읽기 요약",
	Reading: "읽기",
	"Retry & Fallback": "재시도 및 대체 모델",
	"Rules (TTSR)": "규칙 (TTSR)",
	Sampling: "샘플링",
	Services: "서비스",
	Sharpshooter: "Sharpshooter",
	Skills: "스킬",
	Speech: "음성",
	"Startup & Updates": "시작 및 업데이트",
	"Status Line": "상태 표시줄",
	Stream: "스트림",
	Subagents: "서브에이전트",
	Theme: "테마",
	Thinking: "사고",
	Timeouts: "시간 초과",
	"Tiny Model": "경량 모델",
	Todos: "할 일",
	Vision: "비전",
};

export const KO_SETTINGS: Record<string, { label: string; description?: string }> = {
	"act.enabled": {
		label: "Act (판별 모델 요소 선택)",
		description:
			"브라우저 사용 시 tab.act/tab.expect와 컴퓨터 사용 시 win.act/win.expect를 활성화합니다. 판별 모델 역할이 의도에 맞는 요소를 선택하거나 화면을 확인합니다. 자동으로 설정하면 사용 가능한 첫 판별 모델이 네이티브일 때 활성화됩니다.",
	},
	"advisor.continueSeverity": {
		label: "어드바이저 재개 심각도",
		description:
			"에이전트가 최종 답변을 마친 뒤 다시 깨우는 어드바이저 메모의 최소 심각도입니다. 이보다 낮은 심각도의 메모는 대화 기록 끝에 카드로 남으며 다음 메시지와 함께 에이전트에 전달됩니다.",
	},
	"advisor.enabled": {
		label: "어드바이저 활성화",
		description: "'advisor' 역할에 할당된 보조 모델을 연결해 각 턴을 수동적으로 검토하고 메모를 주입합니다.",
	},
	"advisor.evictStaleResults": {
		label: "어드바이저 이전 결과 정리",
		description:
			"각 검토 전에 이전 검토에서 생성된 어드바이저의 read/grep/glob 출력을 짧은 자리 표시자로 대체합니다. 가장 최근 검토 결과는 유지됩니다.",
	},
	"advisor.immuneTurns": {
		label: "어드바이저 중단 면제 턴 수",
		description:
			"어드바이저의 우려 사항이나 차단 요인으로 중단된 후, 지정한 기본 턴 수 동안 추가 우려 사항은 중단 없는 부가 메모로 전달합니다. 차단 요인은 이 대기 기간에 영향을 받지 않습니다.",
	},
	"advisor.maxNotesPerUpdate": {
		label: "어드바이저 업데이트당 최대 메모 수",
		description:
			"어드바이저 프롬프트 업데이트당 허용되는 비차단 조언 메모의 최대 개수입니다(1–32; UI에서는 1–5 빠른 선택 제공). 차단 요인은 제외됩니다.",
	},
	"advisor.reviewInterval": {
		label: "어드바이저 검토 간격",
		description:
			"WATCHDOG.yml 목록이 없을 때의 기본 어드바이저 주기입니다. 조건에 맞는 기본 업데이트 N회마다 검토합니다(1 = 매 업데이트). 건너뛴 업데이트는 다음 예정된 검토 때 함께 전송됩니다.",
	},
	"advisor.reviewMode": {
		label: "어드바이저 검토 모드",
		description:
			"WATCHDOG.yml 목록이 없을 때의 기본 어드바이저 주기입니다. turn은 매 기본 턴마다 검토하고, agent-end는 최종 응답 시에만 검토합니다.",
	},
	"advisor.syncBacklog": {
		label: "어드바이저 대기열 동기화",
		description:
			"어드바이저의 밀린 검토 수가 임계값 미만으로 떨어질 때까지 기본 에이전트를 일시정지합니다. 숫자 값은 최대 30초까지 대기하며, strict는 시간 제한 없이 예정된 모든 검토를 기다립니다. Off는 따라잡기 지연을 비활성화합니다. 중단, 실패, 정리 시 대기가 해제됩니다.",
	},
	"archive.enabled": {
		label: "아카이브",
		description:
			"읽기 전용 archive eval 프렐류드를 활성화합니다(프롬프트 기록, 최근 프로젝트, 이전 세션 및 요약 제공).",
	},
	"ask.enabled": { label: "Ask", description: "대화형 사용자 질문을 위한 ask 도구를 활성화합니다." },
	"ask.notify": { label: "Ask 알림", description: "ask 도구가 입력을 기다릴 때 알림을 표시합니다." },
	"ask.timeout": {
		label: "Ask 시간 초과",
		description:
			"지정한 초가 지나면 ask 양식의 현재 값(사전 선택된 답변)을 자동으로 제출합니다(0은 비활성화). cfg:// 승인 프롬프트에도 적용되며, 응답하지 않은 승인은 자동 제출 대신 쓰기를 거부합니다.",
	},
	"astEdit.enabled": { label: "AST 편집", description: "구조적 AST 재작성을 위한 ast_edit 도구를 활성화합니다." },
	"astGrep.enabled": { label: "AST 검색", description: "구조적 AST 검색을 위한 ast_grep 도구를 활성화합니다." },
	"async.maxJobs": {
		label: "최대 백그라운드 작업 수",
		description: "동시에 실행할 수 있는 백그라운드 작업의 최대 개수입니다(기본값: 100).",
	},
	"async.pollWaitDuration": {
		label: "폴링 최대 대기 시간",
		description:
			"`hub`가 백그라운드 작업을 모니터링하며 대기하는 시간입니다. 고정값은 매번 해당 시간만큼 대기합니다. `smart`는 적응형으로 5초부터 시작해 연속 대기 시 최대 5분까지 점차 늘어나며, 약 1분간 대기가 없으면 5초로 초기화됩니다.",
	},
	"async.printWake": {
		label: "작업 결과 시 출력 모드 재개",
		description:
			"출력 모드(-p, --mode json)에서 마지막 프롬프트 이후에도 관리되는 백그라운드 작업의 결과를 기다리고, 결과가 오면 세션을 깨워 처리합니다. &로 실행해 둔 셸 하위 프로세스는 최종 답변을 지연시키지 않습니다. 끄면 프롬프트를 처리한 뒤 종료하며, 오래 걸리는 bash/eval 호출은 포그라운드에서 실행됩니다.",
	},
	"async.widgets": {
		label: "실시간 작업 위젯",
		description:
			"실행 중인 각 백그라운드 작업의 출력에서 생성한 실시간 위젯(차트, 막대, 상태 그리드)을 대기 카드, 작업 알약, 작업 시트에 표시하고 긴 셸 명령에 한 줄 설명을 붙입니다. `widget` 모델 역할(기본값: `smol`)이 작업당 하나의 사양과 최대 하나의 설명을 작성하며 이후 업데이트에는 추가 모델 호출이 필요하지 않습니다.",
	},
	"auth.accountPolicies": {
		label: "계정 정책",
		description:
			"계정별 인증 라우팅 및 할당량 정책(JSON 배열)입니다. 일반적으로 omp auth-gateway 또는 usage 워크플로에서 기록합니다.",
	},
	"auth.broker.token": {
		label: "인증 브로커 토큰",
		description: "인증 브로커에 접근하기 위한 토큰입니다. 일반적으로 OMP_AUTH_BROKER_TOKEN 환경 변수로 설정합니다.",
	},
	"auth.broker.url": {
		label: "인증 브로커 URL",
		description:
			"자격 증명을 프록시하는 원격 `omp auth-broker serve` 호스트 주소입니다. 일반적으로 OMP_AUTH_BROKER_URL 환경 변수로 설정합니다.",
	},
	"auth.encrypt": {
		label: "로컬 자격 증명 암호화",
		description:
			"시스템 키체인을 사용해 자격 증명 데이터베이스를 보호합니다. 지정하지 않으면 Core가 기존 데이터베이스와 OS 지원 여부에 따라 자동으로 결정합니다.",
	},
	"auth.unpausedProviders": {
		label: "일시중지 해제된 제공자",
		description:
			"일시중지된 제공자를 다시 활성화해 로그인, 토큰 갱신, 저장된 자격 증명을 다시 사용할 수 있게 합니다. 각 일시중지 항목에는 사용자가 감수할 계정 위험이 명시됩니다. 프로젝트 설정에서는 이 값을 지정할 수 없습니다.",
	},
	autoResume: {
		label: "자동 재개",
		description:
			"현재 디렉터리의 가장 최근 세션을 자동으로 재개합니다. 해당 모델을 복원할 수 없고 모델 대체가 비활성화된 경우 대화형 시작 시 경고를 표시하고 저장된 기록 없이 새 세션을 시작합니다.",
	},
	autocompleteMaxVisible: {
		label: "자동 완성 항목 수",
		description: "자동 완성 드롭다운에 표시할 최대 항목 수입니다(3–20).",
	},
	"autolearn.autoContinue": {
		label: "중지 시 자동 수집 실행",
		description:
			"켜면 에이전트가 중지될 때 비공개 수집 턴을 1회 자동 실행합니다(추가 토큰 사용). 끄면 상시 Auto-Learn 안내만 유지됩니다.",
	},
	"autolearn.enabled": {
		label: "Auto-Learn (실험적)",
		description:
			"에이전트가 중지된 뒤 교훈을 메모리에 기록하고 격리된 관리형 스킬을 생성하거나 개선하도록 유도합니다.",
	},
	"autolearn.minToolCalls": {
		label: "Auto-Learn 최소 도구 호출 수",
		description: "세션 내 도구 호출 횟수가 이 값에 도달해야 Auto-Learn 수집을 트리거합니다(기본값: 5).",
	},
	"bash.allowCompoundCommands": {
		label: "복합 명령 허용",
		description:
			"리터럴 && 체인의 각 명령을 개별적으로 평가합니다. 일치하지 않는 명령에는 일반 bash 승인 정책과 모드가 적용됩니다.",
	},
	"bash.allowedEnvVars": {
		label: "Bash 허용 환경 변수",
		description:
			"bash.patterns 허용 규칙과 일치시킬 때 선행 KEY=VALUE 접두사로 허용할 정확한 환경 변수 이름 목록입니다(와일드카드 불가). 모든 값이 허용되므로 안전한 빌드/테스트 변수만 나열하세요. 실행 동작을 바꾸는 변수(PATH, LD_PRELOAD, BASH_ENV, *_RUNNER, *_WRAPPER)는 임의 명령 실행을 허용할 수 있습니다.",
	},
	"bash.direnv": {
		label: "direnv 자동 불러오기",
		description:
			"수동으로 `direnv exec`를 실행하지 않아도 devenv 도구와 환경 변수를 사용할 수 있도록 저장소의 direnv/devenv `.envrc`를 bash 세션에 자동으로 불러옵니다. direnv 허용 목록을 준수하므로 `direnv allow`로 승인하지 않은 `.envrc`는 실행되지 않습니다.",
	},
	"bash.direnvLoadTimeoutMs": {
		label: "direnv 로드 시간 초과 (ms)",
		description:
			"최초 `direnv export`의 최대 대기 시간입니다(콜드 상태의 devenv 셸은 느릴 수 있음). 시간 초과 시 direnv 환경 없이 세션을 실행합니다.",
	},
	"bash.enabled": { label: "Bash", description: "셸 명령 실행을 위한 bash 도구를 활성화합니다." },
	"bash.gitGuard": {
		label: "Git 보호",
		description:
			"저장소의 기본 체크아웃에서 공유 작업을 버리거나 이동하는 git 명령(stash, reset --hard 또는 다른 커밋으로 리셋, 병합/리베이스 충돌 외의 checkout/switch/restore)을 거부합니다. 연결된 워크트리에서는 버려질 커밋되지 않은 변경 사항을 먼저 저장한 뒤 실행합니다.",
	},
	"bash.patterns": {
		label: "Bash 승인 패턴",
		description:
			"순서가 있는 bash 명령 승인 규칙입니다. 각 항목은 match와 approval 필드를 가지며 '*' 와일드카드만 지원합니다.",
	},
	"bashInterceptor.enabled": { label: "Bash 인터셉터", description: "전용 도구가 있는 셸 명령을 차단합니다." },
	"bashInterceptor.patterns": {
		label: "Bash 인터셉터 규칙",
		description:
			"순서가 있는 bash 인터셉터 규칙입니다. 정규식 패턴이 일치하면 해당 전용 도구를 대신 사용하도록 안내합니다.",
	},
	"binja.installDir": {
		label: "Binary Ninja 설치 디렉터리",
		description:
			"Binary Ninja 코어 라이브러리가 있는 디렉터리 또는 macOS .app 번들 경로입니다. 비워 두면 $BN_INSTALL_DIR, Binary Ninja 사용자 폴더의 lastrun 파일, 기본 설치 경로 순으로 탐색합니다.",
	},
	"binja.python": {
		label: "Binary Ninja Python",
		description:
			"설치 경로의 python 디렉터리에서 Binary Ninja API를 불러올 수 있는 Python 3 인터프리터입니다. 비워 두면 자동으로 감지합니다.",
	},
	"branchSummary.enabled": { label: "브랜치 요약", description: "브랜치를 벗어날 때 요약을 생성할지 묻습니다." },
	"branchSummary.reserveTokens": {
		label: "브랜치 요약 예약 토큰",
		description: "브랜치 요약 생성을 위해 예약하는 컨텍스트 토큰 수입니다(기본값: 16384).",
	},
	"browser.cdpUrl": {
		label: "브라우저 CDP URL",
		description:
			"브라우저를 새로 실행하는 대신 연결할 기본 HTTP CDP 검색 엔드포인트(예: http://127.0.0.1:9222)입니다. 도구 호출에서 명시한 app 설정이 우선합니다.",
	},
	"browser.cmux": {
		label: "cmux 브라우저",
		description:
			"cmux 소켓을 사용할 수 있을 때 브라우저 자동화에 cmux WKWebView 표면을 사용합니다(서브에이전트 제외). PI_BROWSER_CMUX=0 또는 PI_BROWSER_CMUX=1로 재정의할 수 있습니다.",
	},
	"browser.enabled": {
		label: "브라우저",
		description: "스크립트 기반 브라우저 자동화를 위한 browser eval 프렐류드를 활성화합니다.",
	},
	"browser.freezeOnTurnEnd": {
		label: "턴 종료 시 브라우저 탭 동결",
		description:
			"턴이 끝나면 유휴 상태에서 애니메이션 페이지가 CPU/GPU를 소모하지 않도록 OMP가 관리하는 헤드리스 Chromium 탭을 동결합니다(WebKit 탭은 요청 시에만 렌더링). 다음 사용 시 자동으로 해제되며, open 호출에 persist:true를 전달하면 해당 탭을 제외할 수 있습니다.",
	},
	"browser.headless": {
		label: "헤드리스 브라우저",
		description:
			"창 없이 브라우저를 실행합니다(비활성화하면 창 표시). 뷰어가 포함된 엔진(macOS)에서는 omp의 WebKit 탭에 창이 즉시 표시되거나 숨겨지며, 그 외 플랫폼에서는 다음 open 호출 시 Chromium이 새 모드로 실행됩니다.",
	},
	"browser.idleCloseSec": {
		label: "브라우저 유휴 닫기 시간 초과",
		description:
			"지정한 초 이상 유휴 상태인 OMP 관리 헤드리스 브라우저 탭과 Tern 브라우저 화면 속 화면을 닫습니다(0 = 닫지 않음, 세션 종료 시에는 정리됨). 릴레이/CDP/직접 실행한 브라우저나 다른 세션의 탭에는 영향을 주지 않습니다.",
	},
	"browser.relay": {
		label: "브라우저 릴레이",
		description:
			'omp 브라우저 릴레이를 통해 사용자의 Chrome 탭을 제어합니다. 확장 프로그램을 한 번 설치하면(`omp browser-relay install`) Chrome 실행 중 네이티브 호스트가 릴레이를 제공합니다. 브라우저 CDP URL보다 우선하며 PI_BROWSER_RELAY=0 또는 PI_BROWSER_RELAY=1로 재정의할 수 있습니다. 서브에이전트는 open 호출에 app: "relay"를 지정하지 않는 한 건너뜁니다.',
	},
	"browser.relayBrowser": {
		label: "릴레이 대상 브라우저",
		description:
			"`omp browser-relay install`이 확장 프로그램을 등록하고 `omp browser-relay chill`이 다시 시작하는 브라우저입니다. 자동은 Google Chrome이 설치되어 있으면 Chrome을, 아니면 처음 찾은 지원 브라우저를 사용합니다. 지정한 브라우저가 설치되어 있지 않으면 다른 브라우저로 대체하지 않고 알립니다.",
	},
	"browser.relayUrl": {
		label: "브라우저 릴레이 URL",
		description:
			"omp 브라우저 릴레이 엔드포인트입니다(기본값: 확장 프로그램의 네이티브 호스트가 제공하는 http://127.0.0.1:9224). 다른 머신에서 포워딩된 릴레이에 연결하려면 주소를 변경하세요.",
	},
	"browser.screenshotDir": {
		label: "스크린샷 디렉터리",
		description:
			"스크린샷을 저장할 디렉터리입니다. 설정하지 않으면 임시 파일에 저장합니다. ~를 지원합니다. 예: ~/Downloads, ~/Desktop, /sdcard/Download (Android)",
	},
	"browser.tern": {
		label: "Tern 브라우저",
		description:
			'Tern 패널 내부에서 브라우저 탭을 omp의 헤드리스 브라우저 대신 omp 패널 위 화면 속 화면(네이티브 웹 뷰)으로 엽니다. 호스팅할 수 있는 Tern 창이 없으면 기본 브라우저로 폴백합니다. 서브에이전트는 open 호출에 app: "tern"을 전달하지 않는 한 건너뜁니다. 명시적 app, 릴레이, 브라우저 CDP URL이 우선하며 app "own"으로 단일 open을 제외할 수 있습니다. PI_BROWSER_TERN=0 또는 PI_BROWSER_TERN=1로 재정의할 수 있습니다.',
	},
	"browser.webkit": {
		label: "WebKit 브라우저",
		description:
			"엔진이 설치되어 있을 때 관리형 Chromium 대신 omp 자체 헤드리스 WebKit 엔진에서 브라우저 탭을 엽니다(설치된 브라우저가 없으면 omp가 Chrome for Testing보다 먼저 ~/.o2/lib/abkit에 다운로드함. '브라우저 WebKit 경로' 참조). 뷰어가 없는 플랫폼의 표시 브라우저와 엔진이 시작하지 못한 탭은 계속 Chromium을 사용합니다. 명시적 app, 릴레이, 브라우저 CDP URL, Tern, cmux가 우선하며 app \"chromium\"으로 단일 open을 제외할 수 있습니다. PI_BROWSER_WEBKIT=0 또는 PI_BROWSER_WEBKIT=1로 재정의할 수 있습니다.",
	},
	"browser.webkitPath": {
		label: "브라우저 WebKit 경로",
		description:
			"omp의 WebKit 엔진 호스트 실행 파일 또는 ABKit 엔진 디렉터리(내부에 ABHost, Windows는 ABHost.exe 포함) 경로입니다. 비워 두면 설치된 엔진 ~/.o2/lib/abkit/ABHost(Windows는 ABHost.exe)를 실행합니다. ~를 지원하며 PI_BROWSER_WEBKIT_PATH로 재정의할 수 있습니다.",
	},
	"btw.inject": {
		label: "/btw 스티어링 주입",
		description:
			"/btw에 메인 세션용 실행 요청·수정·선호 사항이 들어오면 클릭 또는 Alt+I(app.btw.inject)로 보낼 수 있는 스티어링 초안을 <inject> 태그로 제안합니다.",
	},
	"btw.ternActions": {
		label: "/btw 및 사이드 응답 Tern 동작",
		description:
			"Tern에서 요청 시 /btw 및 사이드 응답이 새 블록, 탭, 세션 및 파일을 열 수 있도록 허용합니다. 그 안에서 명령을 실행하거나 블록에 입력·이동·닫기 동작은 절대 수행하지 않습니다.",
	},
	steeringTarget: {
		label: "스티어링 대상",
		description:
			"에이전트 작업 중 Enter 동작: steer는 메시지를 에이전트에 직접 보내고, aside는 실행당 하나의 사이드 대화에서 즉시 응답하며 조치가 필요한 요청만 에이전트에 전달합니다(Enter를 빠르게 두 번 누르면 에이전트에 바로 전송).",
	},
	"task.agentSpotlightOverrides": {
		label: "서브에이전트 Spotlight 재정의",
		description: "에이전트 이름별로 Spotlight 실험 활성 여부를 개별 지정합니다(true 또는 false).",
	},
	"tools.textToolCalls": {
		label: "인밴드 텍스트 도구 호출 위험 허용",
		description:
			"모델이 텍스트로 출력한 도구 호출을 실행합니다(DeepSeek, Kimi K2, Ollama Qwen, 도구 미지원 모델, 답변 내 편집 페이로드). 위험: 파일·웹페이지·이미지가 모델로 하여금 호출을 출력하게 만들 수 있으며 omp는 이를 구분할 수 없습니다. 꺼져 있으면 실패로 보고되고 첫 시도 시 해당 모델 허용 여부를 묻습니다(일반 도구 호출 이력이 있는 모델 제외). 직접 false로 설정하면 묻지 않습니다. /text-tools로 현재 모델을 전환할 수 있으며, 필요한 intent가 없는 호출은 켜져 있어도 거부됩니다. 프로젝트 설정에서는 지정할 수 없습니다.",
	},
	"providers.deltaTunnel": {
		label: "델타 터널",
		description:
			"세션당 하나의 WebSocket으로 omp pass 및 auth-gateway 요청을 보내 이전 요청 이후 변경분만 업로드합니다. 서버가 거부하면 HTTP로 자동 폴백합니다.",
	},
	"task.capEffortAtParent": {
		label: "서브에이전트 사고 깊이를 상위 세션으로 제한",
		description:
			"서브에이전트가 생성한 상위 세션보다 더 깊게 사고하지 않도록 제한합니다(effort 힌트, 이후 변경 및 재개 포함). 끄면 각 서브에이전트가 자체 설정 깊이로 실행됩니다. 사용자의 ^model:level 태그는 제한되지 않습니다.",
	},
	"task.promptCacheFanout": {
		label: "서브에이전트 프롬프트 캐시 헤더 공유",
		description:
			"OpenAI GPT-5.6+에서 함께 시작된 서브에이전트 중 첫 번째가 공유 시스템 프롬프트를 캐시에 기록하고, 나머지는 첫 출력을 기다린 뒤 캐시에서 읽습니다.",
	},
	"live.provider": {
		label: "라이브 음성 공급자",
		description: "실시간 음성 통화를 실행할 서비스입니다. live.endpoint가 설정되면 해당 값이 우선합니다.",
	},
	"live.idleStopMinutes": {
		label: "라이브 유휴 자동 종료(분)",
		description:
			"음성이나 에이전트 작업 없이 지정한 분이 지나면 /live 통화를 자동 종료합니다. 0으로 설정하면 유지됩니다.",
	},
	"mcp.namespaceThreshold": {
		label: "MCP 네임스페이스 임계값",
		description:
			"도구 수가 이 임계값을 초과하는 MCP 서버를 하나의 네임스페이스(eval 전역 객체 및 mcp-<server> 명령)로 묶어 공통 접두사별로 정리합니다. 0은 비활성화합니다.",
	},
	"chat.history": {
		label: "채팅 기록",
		description:
			"별도 설정이 없는 채팅에서 각 메시지와 함께 모델에 전달할 대화 범위입니다. 대화 기록 화면에는 모든 턴이 그대로 표시됩니다.",
	},
	"chat.historyTurns": {
		label: "채팅 기록 깊이",
		description: "별도 설정이 없는 연속 채팅에서 각 메시지와 함께 전송할 이전 턴 수입니다.",
	},
	"chat.systemPrompt": {
		label: "채팅 시스템 프롬프트",
		description:
			"별도 설정이 없는 채팅(omp --chat, GUI 채팅 탭)의 기본 시스템 프롬프트로, 내장 채팅 프롬프트를 대체합니다. 비워 두면 내장 프롬프트를 유지합니다.",
	},
	"checkpoint.enabled": {
		label: "체크포인트/되감기",
		description: "컨텍스트 체크포인트 관리를 위한 checkpoint 및 rewind 도구를 활성화합니다.",
	},
	"claudeResets.autoRedeem": {
		label: "Claude 리셋 자동 사용",
		description:
			"조건에 맞는 Claude Cedar 또는 Juniper 리셋을 자동으로 사용합니다. Cedar는 적용 대상 한도에만 사용되며, Juniper는 단독 5시간 차단만 해제할 수 있습니다. unset은 첫 사용 전 확인을 묻고(프롬프트 UI가 없으면 5분 이내 만료되는 리셋만 사용), yes는 확인 없이 즉시 사용하며, no는 차단 복구와 만료 전 구제를 모두 비활성화합니다.",
	},
	"claudeResets.autoRedeem5h": {
		label: "Claude 저장된 리셋 자동 사용 (5시간)",
		description:
			"5시간 한도만 차단된 경우와 적용되는 최장 한도가 5시간인 만료 임박 크레딧에 Claude Cedar 또는 Juniper 리셋을 사용합니다. 미설정 시 확인을 묻고 프롬프트 없이는 사용하지 않으며, '예'는 확인 없이 사용하고, '아니오'는 사용하지 않습니다.",
	},
	"claudeResets.autoRedeemFable": {
		label: "Claude Fable 리셋 자동 사용",
		description:
			"Fable 주간 사용량과 5시간 윈도우를 함께 복구하는 Claude Fable 출시 리셋을 사용합니다. 이 설정만이 해당 리셋을 제어합니다. 미설정 시 확인을 묻고 프롬프트 없이는 사용하지 않으며, '예'는 확인 없이 사용하고, '아니오'는 사용하지 않습니다.",
	},
	"claudeResets.autoRedeemWeekly": {
		label: "Claude 저장된 리셋 자동 사용 (주간)",
		description:
			"주간 또는 특정 모델 차단과 적용되는 최장 한도가 주간인 만료 임박 크레딧에 Claude Cedar 리셋을 사용합니다. 미설정 시 확인을 묻고 프롬프트 없이는 사용하지 않으며, '예'는 확인 없이 사용하고, '아니오'는 사용하지 않습니다.",
	},
	"claudeResets.keepCredits": {
		label: "Claude 리셋 자동 사용 예비량",
		description:
			"최소 이 개수만큼의 Claude 리셋을 보유해 둡니다(0이면 마지막 대상 리셋도 자동 사용 허용). 예비량은 조기 구제에는 적용되지만, 5분 이내에 만료되는 대상 리셋에는 적용되지 않습니다.",
	},
	"claudeResets.minBlockedMinutes": {
		label: "Claude 리셋 자동 사용 최소 차단 시간",
		description:
			"자연 해제(소진된 적용 윈도우 중 가장 늦은 리셋 시각)까지 최소 이 분 수 이상 남았을 때만 자동 사용합니다. 5시간 전용 리셋은 주간 또는 모델 단위 차단에 사용되지 않습니다.",
	},
	"claudeResets.salvageHorizonHours": {
		label: "Claude 리셋 만료 구제 기준 시간",
		description:
			"자동 사용이 켜져 있을 때, 적용 윈도우에 유의미한 사용량이 있으면 만료까지 이 시간 이내로 남은 서버 선택 Cedar 리셋을 사용합니다. 0은 조기 구제를 비활성화하며, 5분 이내에 만료되는 대상 Cedar 또는 Juniper 리셋은 사용량이나 예비량과 무관하게 여전히 시도됩니다. 제공자 한도 조건은 그대로 적용됩니다.",
	},
	"codexResets.autoRedeem": {
		label: "Codex 저장된 리셋 자동 사용",
		description:
			"저장된 Codex 속도 제한 리셋을 자동으로 사용합니다. 턴이 막히고 대신 처리할 다른 계정이 없을 때 5시간 또는 주간 윈도우 소진으로 잠긴 계정을 복구하며, 만료 임박 크레딧을 구제합니다. unset은 첫 사용 전 확인을 묻고(프롬프트 UI가 없으면 5분 이내 만료되는 리셋만 사용), yes는 확인 없이 즉시 사용하며, no는 두 검사를 모두 비활성화합니다.",
	},
	"codexResets.autoRedeem5h": {
		label: "Codex 저장된 리셋 자동 사용 (5시간)",
		description:
			"5시간 한도만 차단된 경우와 최장 채팅 윈도우가 5시간인 만료 임박 크레딧에 저장된 Codex 리셋을 사용합니다. 미설정 시 확인을 묻고 프롬프트 없이는 사용하지 않으며, '예'는 확인 없이 사용하고, '아니오'는 사용하지 않습니다.",
	},
	"codexResets.autoRedeemWeekly": {
		label: "Codex 저장된 리셋 자동 사용 (주간)",
		description:
			"주간 차단과 최장 채팅 윈도우가 주간인 만료 임박 크레딧에 저장된 Codex 리셋을 사용합니다. 짧은 429 대기로만 파악된 차단에는 두 Codex 윈도우 조건이 모두 필요합니다. 미설정 시 확인을 묻고 프롬프트 없이는 사용하지 않으며, '예'는 확인 없이 사용하고, '아니오'는 사용하지 않습니다.",
	},
	"codexResets.expirySalvage": {
		label: "만료 예정 Codex 초기화 소진",
		description:
			"채팅 사용량 윈도우가 소진되지 않았더라도 만료가 임박한 저장된 Codex 초기화를 사용합니다(전체 초기화 시 남은 주간 여유량은 포기되고 윈도우가 새로 시작됩니다). 끄면 자동 사용은 소진되어 차단된 계정을 복구할 때만 작동하며 5분 전 마지막 기회를 포함해 만료 예정 크레딧은 그대로 소멸됩니다.",
	},
	"codexResets.keepCredits": {
		label: "Codex 리셋 자동 사용 예비량",
		description:
			"저장된 리셋이 이 개수 미만으로 떨어지지 않도록 자동 사용을 제한합니다(0 = 마지막 크레딧도 자동 사용 가능). 곧 만료되는 크레딧은 예외입니다. 만료될 크레딧을 남겨 두어도 보존 효과가 없기 때문입니다.",
	},
	"codexResets.minBlockedMinutes": {
		label: "Codex 리셋 자동 사용 최소 차단 시간",
		description:
			"자연 해제(소진된 5시간/주간 윈도우 중 가장 늦은 리셋 시각)까지 최소 이 분 수 이상 남았을 때만 자동 사용합니다(짧은 대기를 줄이려고 귀한 크레딧을 쓰지 않도록 방지). 값을 높이면(예: 360) 5시간 전용 차단을 무시할 수 있습니다.",
	},
	"codexResets.salvageHorizonHours": {
		label: "Codex 리셋 만료 구제 기준 시간",
		description:
			"자동 사용이 켜져 있을 때, 어느 한 채팅 윈도우에 유의미한 사용량이 있으면 만료까지 이 시간 이내로 남은 저장된 Codex 리셋을 사용합니다. 0은 조기 구제를 비활성화하며, 5분 이내에 만료되는 크레딧은 사용량과 무관하게 여전히 시도됩니다.",
	},
	"collab.autoStart": {
		label: "자동 시작",
		description:
			"모든 대화형 세션이 시작될 때 collab.relayUrl을 통해 호스팅하고 로컬 레지스트리(omp collab list)에 게시합니다. 세션을 전환하면 방이 교체됩니다.",
	},
	"collab.displayName": {
		label: "표시 이름",
		description: "다른 협업 참가자에게 표시되는 이름입니다(기본값: OS 사용자 이름).",
	},
	"collab.relayUrl": {
		label: "릴레이 URL",
		description: "/collab에서 사용하는 릴레이 주소입니다(wss://host[:port]).",
	},
	"collab.webUrl": {
		label: "웹 UI URL",
		description:
			"/collab 링크에서 사용하는 브라우저 UI 주소입니다. 비워 두면 collab.relayUrl에서 유추하며, 명시적 http://는 localhost에서만 허용됩니다.",
	},
	colorBlindMode: { label: "색각 이상 모드", description: "diff 추가 항목에 초록색 대신 파란색을 사용합니다." },
	"commands.enableClaudeProject": {
		label: "Claude 프로젝트 명령",
		description: ".claude/commands/에서 명령을 불러옵니다.",
	},
	"commands.enableClaudeUser": {
		label: "Claude 사용자 명령",
		description: "~/.claude/commands/에서 명령을 불러옵니다.",
	},
	"commands.enableOpencodeProject": {
		label: "OpenCode 프로젝트 명령",
		description: ".opencode/commands/에서 명령을 불러옵니다.",
	},
	"commands.enableOpencodeUser": {
		label: "OpenCode 사용자 명령",
		description: "~/.config/opencode/commands/에서 명령을 불러옵니다.",
	},
	"commit.cacheEnabled": { label: "커밋 분석 캐시" },
	"commit.cacheTtlDays": { label: "커밋 분석 캐시 보관 일수" },
	"commit.changelogMaxDiffChars": {
		label: "변경 로그 diff 최대 문자 수",
		description: "변경 로그 생성 시 모델에 전달할 diff의 최대 문자 수입니다(기본값: 120000).",
	},
	"commit.enabled": {
		label: "선택적 커밋",
		description: "commit eval 프렐류드와 /commit을 활성화해 이 에이전트와 서브에이전트가 작성한 줄만 커밋합니다.",
	},
	"commit.mapBatchTokenBudget": { label: "커밋 분석 배치 토큰 예산" },
	"commit.mapReduceEnabled": {
		label: "커밋 분석 Map-Reduce",
		description: "큰 diff의 커밋 메시지를 생성할 때 파일별 병렬 분석 후 취합하는 map-reduce 파이프라인을 사용합니다.",
	},
	"commit.mapReduceMaxConcurrency": {
		label: "Map-Reduce 최대 동시성",
		description: "map-reduce 파일별 분석의 최대 동시 실행 수입니다(기본값: 5).",
	},
	"commit.mapReduceMaxFileTokens": {
		label: "Map-Reduce 단일 파일 토큰 상한",
		description: "단일 파일 diff가 이 토큰 수를 초과하면 map-reduce 분석을 사용합니다(기본값: 50000).",
	},
	"commit.mapReduceMinFiles": {
		label: "Map-Reduce 최소 파일 수",
		description: "변경된 파일 수가 이 값 이상일 때 map-reduce 분석을 활성화합니다(기본값: 4).",
	},
	"commit.mapReduceThreshold": { label: "커밋 분석 Map-Reduce 임계값" },
	"commit.mapReduceTimeoutMs": {
		label: "Map-Reduce 시간 초과",
		description: "map-reduce 분석의 시간 초과입니다(밀리초, 기본값: 120000).",
	},
	"compaction.asyncEnabled": {
		label: "비동기 압축",
		description:
			"컨텍스트가 압축 임계값에 가까워지면 백그라운드에서 미리 요약하고, 임계값을 넘으면 준비된 결과를 즉시 반영합니다.",
	},
	"compaction.autoContinue": {
		label: "압축 후 자동 계속",
		description: "자동 압축이 완료되면 현재 턴을 자동으로 이어서 진행합니다.",
	},
	"compaction.dropUseless": {
		label: "불필요한 결과 생략",
		description:
			"컨텍스트상 쓸모없는 것으로 표시된 도구 결과(일치 없음, 대기 시간 초과 등)를 소비 후 정리합니다(캐시 인식).",
	},
	"compaction.enabled": { label: "자동 압축", description: "컨텍스트가 너무 커지면 자동으로 압축합니다." },
	"compaction.experimentalContextManagement": {
		label: "메모 기반 컨텍스트 윈도우 (실험적)",
		description: "컨텍스트 윈도우 전반에 걸쳐 영구 메모와 검색 가능한 원본 기록을 유지합니다.",
	},
	"compaction.handoffSaveToDisk": {
		label: "인계 문서 저장",
		description: "자동 인계 흐름을 위해 생성된 인계 문서를 Markdown 파일로 저장합니다.",
	},
	"compaction.handoffTimeoutSeconds": {
		label: "인계 시간 초과",
		description:
			"인계 문서 생성이 실패 처리되고 자동 압축이 다음 방법을 시도하기까지 허용할 시간(초)입니다. 0으로 설정하면 제한을 해제합니다.",
	},
	"compaction.snapcompactReminder": {
		label: "SnapCompact 복구 알림",
		description:
			"SnapCompact 이후 모델이 history://current/archive에서 이전 도구 호출과 출력을 grep하고 읽을 수 있음을 알립니다.",
	},
	"compaction.idleEnabled": {
		label: "유휴 압축",
		description:
			"유휴 상태에서 토큰 수가 임계값을 초과하면 컨텍스트를 압축합니다. 프롬프트 캐시가 필요한 방식은 유휴 타이머에 맞춰, 나머지 방식은 대화를 재개할 때 실행됩니다.",
	},
	"compaction.idleThresholdTokens": {
		label: "유휴 압축 임계값",
		description: "유휴 압축을 트리거하는 기준 토큰 수입니다.",
	},
	"compaction.spotlightTargetTokens": {
		label: "Spotlight 목표 토큰 수",
		description: "Spotlight로 컨텍스트를 점진적으로 줄일 때 목표로 하는 토큰 수입니다.",
	},
	"compaction.idleTimeoutSeconds": {
		label: "유휴 압축 지연",
		description:
			"압축을 시작하기 전 유휴 상태로 대기할 초 수입니다. 1시간 프롬프트 캐시를 사용하는 경우 대신 캐시가 만료되기 직전에 압축이 실행됩니다.",
	},
	"compaction.keepRecentTokens": {
		label: "압축 시 유지할 최근 토큰 수",
		description: "압축 시 원문 그대로 유지할 최근 메시지의 토큰 수입니다(기본값: 20000).",
	},
	"compaction.methodOrder": {
		label: "압축 방식 순서",
		description:
			"자동 컨텍스트 유지 관리의 우선 폴백 순서입니다. 사용할 수 없거나 실패한 방식은 다음 선택지로 넘어갑니다.",
	},
	"compaction.idleMethodOrder": {
		label: "유휴 압축 방식 순서",
		description:
			"유휴 압축에서 시도할 방식의 순서입니다. Spotlight, 경량 정리, Smolscan, Snapcompact는 프롬프트 캐시가 필요 없어 대화를 재개할 때 실행되고, 서버 압축, 인계, 소프트 압축은 캐시가 유효한 동안 유휴 타이머에 맞춰 실행됩니다.",
	},
	"compaction.midTurnEnabled": {
		label: "턴 중간 압축",
		description:
			"다음 제공자 요청 전 안전한 턴 중간 도구 루프 경계에서 임계값을 확인합니다. 서브에이전트는 전체 할당이 단일 턴이므로 항상 확인합니다.",
	},
	"compaction.modelThresholds": {
		label: "모델별 압축 임계값",
		description:
			"모델 선택기(provider/model-id 또는 provider/…* 접두사)별 압축 임계값 매핑입니다. 토큰 수 또는 백분율로 전역 임계값을 재정의할 수 있습니다.",
	},
	"compaction.modelThresholdsEnabled": {
		label: "모델별 압축 임계값 활성화",
		description: "compaction.modelThresholds 매핑의 적용 여부를 제어합니다.",
	},
	"compaction.remoteEndpoint": {
		label: "원격 압축 엔드포인트",
		description: "원격 압축 서비스의 엔드포인트 URL입니다. 설정하지 않으면 기본 엔드포인트를 사용합니다.",
	},
	"compaction.remoteStreamingV2Enabled": {
		label: "원격 압축 V2",
		description: "호환되는 원격 압축 모델에 Responses 스트리밍 압축을 사용합니다.",
	},
	"compaction.reserveTokens": {
		label: "압축 예약 토큰",
		description:
			"압축 후 모델 응답을 위해 예약할 토큰 수입니다. 비워 두면 명시적 선택이 없는 상태로 간주되며, 작은 컨텍스트 윈도우 복구 시 비율 기반 예약으로 전환될 수 있습니다.",
	},
	"compaction.summaryMaxTokens": {
		label: "압축 요약 토큰 예산",
		description: "일반 컨텍스트 압축 요약의 최대 출력 토큰 수입니다. 비워 두면 기본 예산을 사용합니다.",
	},
	"compaction.supersedeReads": {
		label: "오래된 읽기 결과 대체",
		description: "같은 파일을 다시 읽을 때 이전 읽기 결과를 정리합니다(캐시 인식, 매 턴 실행).",
	},
	"compaction.thresholdPercent": {
		label: "압축 임계값",
		description:
			"컨텍스트 유지 관리를 위한 백분율 임계값입니다. Default로 설정하면 기존 예약 토큰 기반 동작을 사용합니다.",
	},
	"compaction.thresholdTokens": {
		label: "압축 토큰 한도",
		description: "컨텍스트 유지 관리를 위한 고정 토큰 한도입니다. 설정 시 백분율 임계값을 재정의합니다.",
	},
	"compaction.v2RetainedMessageBudget": {
		label: "원격 압축 V2 유지 토큰 예산",
		description: "원격 압축 V2에서 원문 그대로 유지하는 메시지의 토큰 예산입니다(기본값: 64000).",
	},
	"completion.notify": { label: "완료 알림", description: "에이전트가 턴을 마칠 때 알림을 표시합니다." },
	"composer.predictionAlternatives": {
		label: "대안 입력 예측",
		description:
			"한 번의 요청으로 가능성이 높은 순서대로 최대 4개의 서로 다른 입력 예측을 요청합니다. 흐린 미리보기는 초안과 일치하는 첫 번째 제안을 표시하며, 삽입 후 ⇥을 다시 눌러 다른 제안을 선택할 수 있습니다. 요청 횟수는 동일하며 출력 토큰만 소량 늘어납니다.",
	},
	"composer.predictionTimeoutMs": {
		label: "입력 예측 시간 제한",
		description:
			"입력 예측을 기다리는 최대 시간입니다. 이 시간 안에 도착하지 않은 예측은 표시하지 않습니다. 제공자가 느려 예측이 자주 시간 초과되면 값을 늘리세요.",
	},
	"composer.predictions": {
		label: "입력창 예측",
		description:
			"턴이 끝나면 현재 모델이 다음 메시지를 예측해 빈 입력창에 흐린 텍스트로 표시합니다. Tab(또는 →)을 누르면 전송하지 않고 입력됩니다. 추가 사용량: 완료된 각 턴마다 전체 대화에 대한 유료 요청이 1회 추가 전송됩니다(/stats에 반영).",
	},
	"composer.providerIcon": {
		label: "제공자 아이콘",
		description:
			"네이티브 입력창 표시줄에서 모델 이름 앞에 제공자 아이콘을 표시합니다. /model 허브에서 설정한 아이콘(models.yml의 `providerIcons`)을 우선 사용하고, 없으면 Tern의 기본 로고를 사용합니다.",
	},
	"composer.recallClearedDrafts": {
		label: "지운 초안 불러오기",
		description:
			"Ctrl+C로 지운 초안을 종료 전까지 로컬 ↑/↓ 기록에 보관해 다시 불러올 수 있게 합니다. 비활성화하면 이후 지운 초안부터 적용됩니다.",
	},
	"composer.shape": { label: "입력창 형태", description: "입력창과 상태 표시줄의 시각적 레이아웃입니다." },
	"composer.tokenRate": {
		label: "생성 속도",
		description:
			"실시간 토큰 생성 속도(tok/s)를 작업 행의 세션 제목 옆 또는 네이티브 입력창 바의 사고 수준 바로 뒤에 표시하며, 턴 사이에도 마지막 측정값을 유지합니다. 스트리밍 델타에서 추정하고 각 메시지 완료 시 제공자의 청구 출력 토큰 수로 보정합니다.",
	},
	"computer.backend": {
		label: "컴퓨터 제어 백엔드",
		description: "자동 감지 또는 플랫폼 네이티브 데스크톱 캡처 및 입력 백엔드를 명시적으로 선택합니다.",
	},
	"computer.backgroundFallback": {
		label: "컴퓨터 백그라운드 폴백",
		description:
			"창 입력의 백그라운드 경로를 사용할 수 없을 때의 동작입니다. 제어권 전환으로 재실행한 뒤 앱에 포커스를 되돌리거나(macOS; 기타 플랫폼은 일반 제어권 전환), 거부하여 에이전트가 직접 포그라운드를 가져오거나 macOS 메뉴를 열지 못하게 합니다.",
	},
	"computer.display": {
		label: "컴퓨터 디스플레이",
		description: "활성 창의 디스플레이(active), 모든 디스플레이(all) 또는 네이티브 디스플레이 ID를 지정합니다.",
	},
	"computer.enabled": {
		label: "컴퓨터 제어",
		description: "스크립트로 호스트 데스크톱을 제어하는 eval 프렐류드(스크린샷, 입력, 손쉬운 사용)를 활성화합니다.",
	},
	"computer.maxHeight": { label: "컴퓨터 스크린샷 최대 높이", description: "스크린샷의 최대 높이(픽셀)입니다." },
	"computer.maxWidth": { label: "컴퓨터 스크린샷 최대 너비", description: "스크린샷의 최대 너비(픽셀)입니다." },
	"computer.takeover": {
		label: "컴퓨터 제어권 전환",
		description:
			"창 입력이 백그라운드에서 실행되는 대신 실제 포인터와 키보드 제어권을 가져오는 조건입니다(Escape 키로 중지할 수 있음).",
	},
	"contextFiles.extra": {
		label: "추가 컨텍스트 파일",
		description:
			'AGENTS.md와 함께 불러올 추가 지침 파일 이름 목록입니다. 경로가 아닌 파일 이름의 JSON 배열(예: ["AGENTS.local.md"])로 지정하며, []는 추가 파일을 비활성화합니다. 새 세션을 시작해야 적용됩니다.',
	},
	"contextPromotion.enabled": {
		label: "컨텍스트 자동 승격",
		description:
			"컨텍스트 오버플로 시 압축 대신 모델의 contextPromotionTarget으로 승격합니다. 재시도 대체 모델 전환은 '재시도 모델 대체' 설정에서 제어합니다.",
	},
	cycleOrder: {
		label: "모델 순환 순서",
		description: "빠른 모델 전환 시 순환할 모델 역할 순서입니다(기본값: smol → default → slow).",
	},
	"debug.enabled": { label: "디버그", description: "DAP 기반 디버깅을 위한 debug 도구를 활성화합니다." },
	defaultThinkingLevel: { label: "사고 수준", description: "사고 기능을 지원하는 모델의 추론 깊이입니다." },
	"dev.autoqa": {
		label: "Auto QA",
		description:
			"자동 도구 문제 보고(xd://report_issue) 기능입니다. 기본으로 켜져 있으며 첫 보고 시 동의를 요청하고, 거부하면 명시적으로 다시 켤 때까지 보고를 중단합니다.",
	},
	"dev.perfSampling": {
		label: "백그라운드 CPU 샘플링",
		description:
			"에이전트가 실행되는 동안 임의 간격으로 모든 스레드를 5~20초간 CPU 프로파일링합니다. 데몬이 CPU 핫스팟과 이벤트 루프 지연을 에이전트 디렉터리의 perf/perf.db에 집계합니다.",
	},
	"dev.perfPush.endpoint": {
		label: "CPU 샘플링 요약 엔드포인트",
		description:
			"백그라운드 CPU 샘플링이 켜져 있는 동안 12시간마다 CPU 샘플 요약을 수신할 전체 URL입니다. 요약 토큰도 함께 설정해야 하며, omp 자체의 함수·스레드·시간만 포함되고 프로젝트·프롬프트·명령은 절대 포함되지 않습니다.",
	},
	"dev.perfPush.token": {
		label: "CPU 샘플링 요약 토큰",
		description: "CPU 샘플링 요약 엔드포인트로 전송되는 Bearer 토큰입니다.",
	},
	"dev.autoqaConsent": {
		label: "Auto QA 동의 상태",
		description:
			"자동 도구 문제 보고 공유 동의 상태입니다. unset = 첫 보고 시 확인, granted = 기록 및(푸시 설정 시) 전송, denied = 조용히 무시.",
	},
	"dev.autoqaPush.endpoint": {
		label: "Auto QA 푸시 엔드포인트",
		description: "Auto QA JSON 보고서를 수신할 전체 URL입니다(기본값: https://qa.omp.sh/v1/grievances).",
	},
	"dev.autoqaPush.token": {
		label: "Auto QA 푸시 토큰",
		description: "Auto QA 보고서를 푸시할 때 사용하는 인증 토큰입니다.",
	},
	disabledExtensions: {
		label: "비활성화된 확장 기능",
		description: "ID 기준으로 비활성화된 확장 기능 목록입니다(확장 기능 패널에서 관리).",
	},
	disabledProviders: {
		label: "비활성화된 제공자",
		description: "비활성화된 제공자 ID 목록입니다. 기능 검색 소스와 모델 선택기의 제공자 모두에 적용됩니다.",
	},
	"disassembler.backend": {
		label: "디스어셈블러",
		description:
			"read의 분석 선택기와 eval의 dsm 네임스페이스에 사용할 백엔드입니다. 일반 실행 파일 읽기는 메타데이터만 표시합니다. Auto는 IDA Pro가 설치되어 있으면 IDA Pro를, 없으면 Ghidra(첫 분석 시 다운로드)를 사용하며, Binary Ninja는 직접 선택한 경우에만 사용합니다.",
	},
	"disassembler.idleCloseSec": {
		label: "유휴 닫기 시간 초과",
		description:
			"지정한 초 이상 유휴 상태인 참조 없는 데이터베이스를 저장하고 닫습니다(0 = 닫지 않음). 유지 중인 dsm 핸들은 열린 상태를 유지하며, 다시 열 때 exec 네임스페이스가 초기화됩니다.",
	},
	"disassembler.maxOpen": {
		label: "최대 동시 열기 데이터베이스 수",
		description:
			"프로젝트당 동시에 열 수 있는 최대 데이터베이스 수입니다(각 항목은 omp ps에서 백엔드와 바이너리 라벨이 붙은 disasm 단위로 표시). 새 항목을 열면 참조 없는 유휴 항목이 닫힙니다. 작업이 끝나면 유지 중인 dsm 핸들을 닫으세요.",
	},
	"display.advisorCollapsedLines": {
		label: "어드바이저 접힌 표시 줄 수",
		description:
			"접힌 어드바이저 카드 헤더 아래에 표시할 최대 메모 줄 수입니다(0은 전체 미리보기 유지, 도구 출력 토글로 펼치기 가능).",
	},
	"display.cacheMissMarker": {
		label: "캐시 미스 표시",
		description: "요청이 프롬프트 캐시를 놓친(미스한) 어시스턴트 턴 뒤에 구분선을 표시합니다.",
	},
	"display.stepSummaries": {
		label: "단계 요약",
		description:
			"도구를 호출한 각 단계의 사용량 행 위에 쉬운 영어 설명을 표시합니다. 읽기 그룹으로 접힌 단계는 별도의 행이 없어 설명이 표시되지 않습니다. 설명마다 tiny 역할 모델에 작은 요청을 보내며, models.offline이 꺼져 있으면 다른 제공자의 모델일 수 있습니다. 요청에는 해당 단계의 텍스트와 도구 호출 및 결과가 포함되지만, 사용자의 요청이나 모델의 사고 과정은 포함되지 않습니다.",
	},
	"display.collapseCompacted": {
		label: "압축된 기록 접기",
		description:
			"실시간 대화 기록에서 압축 이전 기록을 요약 구분선 뒤로 접어 표시합니다. 비활성화하면 각 압축 지점에 구분선을 두고 전체 대화 기록을 그대로 표시합니다.",
	},
	"display.hideToolActivity": {
		label: "도구 활동 숨기기",
		description: "모델이 시작한 도구 호출과 결과를 대화 기록에서 숨깁니다.",
	},
	"display.pinnedAgents": {
		label: "고정된 에이전트",
		description:
			"입력창 위에 고정되는 활성 에이전트 이동 목록입니다(off: 숨김, collapsed: 펼치기 버튼과 함께 몇 줄만 표시, full: 전체 표시).",
	},
	"display.shellVisualization": {
		label: "셸 시각화",
		description: "bash 명령을 일반 셸 명령 대신 대화형 실행 시각화로 표시합니다.",
	},
	"display.shimmer": {
		label: "쉬머 애니메이션",
		description: "작업/로딩 메시지의 애니메이션 스타일입니다. 동작 줄이기 또는 모션 없음 설정 시 꺼집니다.",
	},
	"display.showTokenUsage": {
		label: "토큰 사용량 표시",
		description: "어시스턴트 메시지에 턴별 토큰 사용량을 표시합니다.",
	},
	"display.showTurnTime": {
		label: "턴 소요 시간 표시",
		description:
			"어시스턴트 메시지의 사용량 행에 프롬프트부터 응답 완료까지의 총 소요 시간(도구 호출 포함)을 표시합니다.",
	},
	"display.smoothStreaming": {
		label: "부드러운 스트리밍",
		description:
			"청크가 도착하는 동안 어시스턴트 텍스트와 스트리밍 도구 입력을 부드럽게 표시합니다(Tern은 어시스턴트 텍스트를 자체적으로 타이핑 출력).",
	},
	"display.subagentLivePreview": {
		label: "서브에이전트 실시간 미리보기",
		description: "고정된 각 서브에이전트 행 아래에 현재(또는 가장 최근) 도구 호출을 표시합니다.",
	},
	"display.toolActivity": {
		label: "도구 활동 표시",
		description:
			"모델이 호출한 도구 활동을 대화 기록에 표시하는 방식입니다(간결 모드는 호출당 상태 행 1줄만 표시하며 도구 출력 전환으로 전체 카드를 열 수 있습니다).",
	},
	doubleEscapeAction: {
		label: "Esc 두 번 누르기 동작",
		description:
			"입력창이 비어 있을 때 Esc를 두 번 누르면 실행할 동작입니다(기록 되감기 선택, 세션 트리 열기 또는 동작 없음).",
	},
	"edit.autoRepair.enabled": {
		label: "구문 분석 오류 자동 복구",
		description:
			"편집으로 파일의 AST 구문 분석이 깨지면 smol 모델에 손상된 영역의 수정을 요청합니다(재분석으로 검증하며, 실패 시 경고 표시).",
	},
	"edit.blackbox.enabled": {
		label: "구문 분석 오류 기록",
		description: "편집으로 AST 구문 분석 오류가 발생하면 변경 전/후 전체 소스 코드를 진단 로그에 추가합니다.",
	},
	"edit.blockAutoGenerated": {
		label: "자동 생성 파일 편집 차단",
		description: "자동 생성된 것으로 보이는 파일(protoc, sqlc, swagger 등)의 편집을 방지합니다.",
	},
	"edit.enforceSeenLines": {
		label: "확인된 줄 보호 강제",
		description: "이전 read/검색에서 전체가 표시된 적 없는 줄을 기준으로 한 편집을 거부합니다.",
	},
	"edit.fuzzyMatch": { label: "유사 일치", description: "공백 차이에 대해 신뢰도가 높은 유사 일치를 허용합니다." },
	"edit.fuzzyThreshold": { label: "유사 일치 임계값", description: "유사 일치를 허용할 유사도 임계값입니다(0–1)." },
	"edit.magic.model": {
		label: "매직 편집 모델",
		description:
			"매직 모드 변경 사항을 적용할 모델 선택자 또는 역할 별칭(@slow)입니다. 비워 두면 smol 역할을 사용합니다",
	},
	"edit.mode": {
		label: "편집 모드",
		description:
			"편집 도구 변형(replace, patch, hashline 또는 apply_patch)을 선택합니다. none은 edit 도구를 제거하고 bash만 유지합니다.",
	},
	"edit.modelVariants": {
		label: "모델별 편집 변형",
		description:
			"모델 선택기 패턴과 편집 도구 변형(replace, patch, hashline, apply_patch, sloppy)의 매핑입니다. 처음 일치하는 항목이 적용됩니다.",
	},
	"edit.recoverInlineEdits": {
		label: "인라인 편집 페이로드 복구",
		description:
			"도구 호출을 텍스트로 작성하는 모델에서 일반 텍스트 편집 페이로드를 edit 도구 호출로 변환해 실행합니다. '인밴드 텍스트 도구 호출 위험 허용' 설정을 따르며 동일한 주의사항이 적용됩니다.",
	},
	"edit.streamingAbort": {
		label: "미리보기 실패 시 중단",
		description: "패치 미리보기가 실패하면 스트리밍 edit 도구 호출을 중단합니다.",
	},
	emojiAutocomplete: {
		label: "이모지 자동 완성",
		description: "`:name:` 단축 코드로 이모지를 제안하고 `:D`, `:-)` 같은 텍스트 이모티콘을 변환합니다.",
	},
	enabledModels: {
		label: "허용 모델 목록",
		description:
			"사용 가능한 모델을 제한하는 선택기 패턴 목록입니다. 비워 두면 제한하지 않습니다(경로 범위별 설정 지원).",
	},
	enabledProviders: {
		label: "활성화된 기능 제공자",
		description: "추가로 활성화할 기능 검색 제공자 ID 목록입니다(경로 범위별 설정 지원).",
	},
	encourageEdits: {
		label: "편집 도구 사용 권장",
		description: "파일 편집 시 edit 도구 사용을 요구하고 sed/perl/python을 이용한 편집을 금지합니다.",
	},
	"error.notify": { label: "오류 알림", description: "에이전트가 오류로 중지될 때 알림을 표시합니다." },
	"eval.autoProvision": {
		label: "Eval 환경 자동 구성",
		description: "최초 설치 시 관리형 JavaScript eval 패키지 환경을 자동으로 생성합니다.",
	},
	"eval.jl": {
		label: "Julia Eval 백엔드",
		description: "eval 도구가 Julia 셀을 영구 Julia 커널로 전달하도록 허용합니다.",
	},
	"eval.js": {
		label: "JavaScript Eval 백엔드",
		description: "eval 도구가 JavaScript 셀을 프로세스 내 런타임으로 전달하도록 허용합니다.",
	},
	"eval.py": {
		label: "Python Eval 백엔드",
		description: "eval 도구가 Python 셀을 IPython 커널로 전달하도록 허용합니다.",
	},
	"eval.rb": {
		label: "Ruby Eval 백엔드",
		description: "eval 도구가 Ruby 셀을 영구 Ruby 커널로 전달하도록 허용합니다.",
	},
	"eval.tools.enabled": {
		label: "Eval 정의 도구",
		description:
			"eval 셀에서 task, agent(), workpool() 서브에이전트가 호출할 수 있는 도구(Python의 @tool, JS의 tool(fn))를 정의하도록 허용합니다.",
	},
	"eval.workpool.freshAgents": {
		label: "Workpool 새 에이전트 사용",
		description:
			"워커를 재사용하거나 대기 항목을 묶어 처리하는 대신 모든 workpool 항목마다 새 서브에이전트를 생성합니다.",
	},
	"exa.enableResearcher": {
		label: "Exa Researcher",
		description: "AI 기반 심층 조사를 위한 Exa researcher 도구를 활성화합니다.",
	},
	"exa.enableSearch": {
		label: "Exa 검색",
		description: "Exa 기본 검색, 심층 검색, 코드 검색 및 크롤링 도구를 활성화합니다.",
	},
	"exa.enableWebsets": { label: "Exa Websets", description: "Exa webset 관리 및 보강 도구를 활성화합니다." },
	"exa.enabled": { label: "Exa", description: "Exa 웹 검색 제공자를 활성화합니다." },
	"exa.searchDelayMs": {
		label: "Exa 검색 지연",
		description: "Exa 웹 검색 요청 사이의 최소 지연 시간(밀리초)입니다. 0으로 설정하면 속도 조절을 비활성화합니다.",
	},
	expandThinkingBlocks: {
		label: "사고 블록 펼치기",
		description: "턴이 끝날 때 완료된 사고 블록을 접지 않고 펼친 상태로 유지합니다.",
	},
	extendedContext: {
		label: "확장 컨텍스트",
		description:
			"지원되는 경우 더 큰 컨텍스트 윈도우를 사용합니다(추가 요금이 발생할 수 있음). 끄면 기본 또는 표준 요금 윈도우를 유지합니다.",
	},
	"extensionHandlers.modeControl": {
		label: "확장 기능 모드 제어",
		description:
			"확장 기능이 ctx.sessionModes.set()을 통해 plan, vibe, goal, loop 모드에 진입하거나 종료할 수 있게 허용합니다. 모드 상태 읽기는 항상 가능합니다.",
	},
	"extensionHandlers.toolCallTimeoutMs": {
		label: "도구 호출 핸들러 시간 초과 (ms)",
		description:
			"확장 기능 tool_call 핸들러의 유효 작업 시간 초과(양의 유한값)입니다. 잘못된 값은 30000ms를 사용하며, OMP 대화상자를 기다리는 시간은 포함되지 않습니다.",
	},
	"extensionRenderers.assistantText": {
		label: "확장 기능 응답 렌더러",
		description:
			"확장 기능이 어시스턴트 응답의 표시 방식을 바꾸고, 제자리에서 다시 그리며, 자체 링크 클릭을 수신할 수 있게 허용합니다. 세션, 내보내기, 모델 컨텍스트에는 원래 작성된 응답이 유지됩니다.",
	},
	"extensionRenderers.transcriptPresenters": {
		label: "확장 기능 대화 기록 프레젠터",
		description:
			"확장 기능이 도구 호출 등의 대화 기록 블록을 전체 표시, 한 줄 압축 표시 또는 숨김으로 렌더링할 수 있게 허용합니다. 세션, 내보내기, 모델 컨텍스트는 변경되지 않습니다.",
	},
	extensions: { label: "확장 기능 경로", description: "시작 시 추가로 불러올 확장 기능 경로 목록입니다." },
	externalThinking: {
		label: "외부 사고",
		description:
			"사용자에게 표시되지 않는 비공개 메모장입니다. 지원되는 GPT, Claude, Gemini의 추론 기능을 비활성화합니다.",
	},
	"features.unexpectedStopDetection": {
		label: "예기치 않은 중지 감지",
		description:
			"어시스턴트가 표시되는 메시지 없이 중지되면 자동으로 복구합니다. Smart 모드는 소형 모델로 텍스트만 출력하고 멈춘 경우도 분류합니다.",
	},
	"features.yieldToAsk": {
		label: "텍스트 질문을 대화형 폼으로 전환",
		description:
			"어시스턴트가 일반 텍스트로 확인이나 선택을 요청하며 턴을 마칠 때 이를 감지해, 턴 완료로 표시하기 전에 대화형 질문 폼을 엽니다.",
	},
	"fetch.enabled": { label: "URL 읽기", description: "read 도구가 URL을 가져와 처리하도록 허용합니다." },
	"find.enabled": {
		label: "Find (시맨틱 grep)",
		description:
			"judge 모델 역할이 평가하는 자연어 파일 및 줄 범위 검색 도구인 find를 활성화합니다. Auto는 사용 가능한 첫 judge가 네이티브 모델일 때 활성화합니다.",
	},
	"find.timeoutMs": {
		label: "찾기 시간 초과",
		description:
			"find 도구 호출 1회에 허용되는 실제 실행 시간(ms, 1000~600000)입니다. 느리거나 직렬로 평가하는 경우 값을 높이세요. 시간이 만료되면 지금까지 검증된 결과를 반환합니다.",
	},
	"find.verifyModel": {
		label: "Find 검증 모델",
		description:
			"find의 구절 검증 시 judge 역할보다 먼저 시도할 모델 선택기(예: openrouter/liquid/d1-ultra)입니다. 파일 이름 및 스케치 순위 지정은 judge 역할을 유지합니다. 미설정 시 검증도 judge 역할이 수행합니다.",
	},
	followUpMode: {
		label: "후속 메시지 모드",
		description: "턴이 완료된 후 대기 중인 후속 메시지를 처리하는 방식입니다.",
	},
	"gc.archive": {
		label: "GC 오래된 세션 보관",
		description: "`omp gc` 실행 시 장기간 비활성 상태인 세션을 보관함으로 이동합니다.",
	},
	"gc.blobs": { label: "GC Blob 정리", description: "`omp gc` 실행 시 더 이상 참조되지 않는 세션 blob을 정리합니다." },
	"gc.coldArchiveAfterDays": {
		label: "비활성 보관 기준 일수",
		description: "이 일수 이상 활동이 없는 세션을 보관함으로 이동합니다(기본값: 30).",
	},
	"gc.compress": {
		label: "비활성 세션 파일 압축",
		description:
			"파일 시스템 투명 압축(APFS, NTFS)으로 비활성 세션 파일을 제자리에서 다시 씁니다. 명시적으로 활성화해야 합니다.",
	},
	"gc.compressAfterDays": {
		label: "압축 기준 유휴 일수",
		description: "이 일수 이상 사용되지 않은 세션 파일을 압축합니다(기본값: 7).",
	},
	"gc.retainNewestGlobal": {
		label: "전역 최신 세션 유지 수",
		description: "오래되었더라도 전역에서 항상 유지할 최신 비활성 세션 수입니다(기본값: 20).",
	},
	"gc.retainNewestPerCwd": {
		label: "디렉터리별 최신 세션 유지 수",
		description: "오래되었더라도 각 작업 디렉터리마다 항상 유지할 최신 비활성 세션 수입니다(기본값: 10).",
	},
	"gc.stale": {
		label: "GC 오래된 파일 정리",
		description:
			"`omp gc --apply` 실행 시 만료된 디버그 보고서, 협업 사본, 고아 마커 등 오래된 사용자 표시 파일도 함께 삭제합니다(기본값: 꺼짐).",
	},
	"gc.staleRetainDays": {
		label: "오래된 파일 보관 일수",
		description: "오래된 파일 정리 시 이 일수 이내의 항목은 유지합니다(기본값: 30).",
	},
	"gc.staleRetainNewest": {
		label: "오래된 파일 최신 유지 수",
		description: "오래된 파일 정리 단계에서 항상 유지할 최신 항목 수입니다(기본값: 20).",
	},
	"gc.wal": { label: "GC WAL 처리", description: "`omp gc` 실행 시 세션 저장소의 WAL을 정리합니다." },
	"generate_image.enabled": {
		label: "이미지 생성",
		description:
			"generate_image 도구(텍스트-이미지 생성 및 편집)를 활성화합니다. tools.xdev가 켜져 있으면 xd:// 장치로 노출됩니다.",
	},
	"ghidra.installDir": {
		label: "Ghidra 설치 디렉터리",
		description:
			"Ghidra 12+ 설치 디렉터리(Ghidra/application.properties 포함)입니다. 비워 두면 $GHIDRA_INSTALL_DIR, Homebrew, ~/.omp/ghidra 관리형 다운로드 순으로 사용합니다.",
	},
	"ghidra.python": {
		label: "Ghidra Python",
		description:
			"pyghidra를 임포트할 수 있는 Python 인터프리터입니다. 비워 두면 설치 경로의 번들 휠로 구성된 관리형 venv를 사용합니다.",
	},
	"git.childRepoDiscovery": {
		label: "하위 저장소 자동 검색",
		description:
			"Git 저장소 밖에서 직계 하위 디렉터리를 스캔해 단일 하위 저장소가 있으면 상태 표시줄, Git/PR 조회, 프롬프트 컨텍스트에 자동으로 사용합니다.",
	},
	"git.enabled": {
		label: "Git 통합 활성화",
		description: "TUI에 Git 브랜치, 상태 및 PR 정보를 표시하고 저장소 메타데이터를 감시합니다.",
	},
	"github.cache.enabled": {
		label: "GitHub 보기 캐시",
		description: "렌더링된 이슈/PR 보기 출력을 ~/.omp/cache/github-cache.db에 캐시해 반복 조회 시 비용을 없앱니다.",
	},
	"github.cache.hardTtlSec": {
		label: "GitHub 캐시 하드 TTL",
		description:
			"소프트 TTL이 지나면 캐시된 행을 반환하고 백그라운드에서 새로고침하며, 하드 TTL이 지나면 삭제합니다(초, 기본값: 7일).",
	},
	"github.cache.softTtlSec": {
		label: "GitHub 캐시 소프트 TTL",
		description: "이 시간 범위 내에서는 캐시된 이슈/PR 보기 행을 즉시 반환합니다(초, 기본값: 5분).",
	},
	"github.enabled": {
		label: "GitHub CLI",
		description:
			"github 도구(저장소, 이슈, 풀 리퀘스트, diff, 검색, 체크아웃, 푸시 및 Actions 감시 워크플로용 op 기반 디스패치)를 활성화합니다.",
	},
	"gitlab.enabled": {
		label: "GitLab CLI",
		description:
			"gitlab 도구를 활성화합니다(프로젝트, 파일, 이슈, 병합 요청, 토론, 검색, 체크아웃, 푸시, CI 파이프라인 워크플로 지원).",
	},
	"glob.enabled": { label: "Glob", description: "glob 패턴 기반 파일 검색을 위한 glob 도구를 활성화합니다." },
	"goal.continuationModes": {
		label: "목표 자동 계속 모드",
		description: '활성 목표가 턴 사이에 자동으로 계속 진행될 수 있는 실행 모드입니다("interactive", "rpc").',
	},
	"goal.enabled": { label: "목표 모드", description: "세션별 목표 모드와 숨겨진 goal 도구를 활성화합니다." },
	"goal.statusInFooter": {
		label: "하단 표시줄에 목표 상태 표시",
		description: "상태 표시줄의 목표 표시기 옆에 토큰 예산을 함께 표시합니다.",
	},
	"grep.contextAfter": {
		label: "Grep 이후 컨텍스트",
		description: "각 grep 일치 항목 뒤에 표시할 컨텍스트 줄 수입니다.",
	},
	"grep.contextBefore": {
		label: "Grep 이전 컨텍스트",
		description: "각 grep 일치 항목 앞에 표시할 컨텍스트 줄 수입니다.",
	},
	"grep.enabled": { label: "Grep", description: "정규식 콘텐츠 검색을 위한 grep 도구를 활성화합니다." },
	hideThinkingBlock: { label: "사고 블록 숨기기", description: "어시스턴트 응답에서 사고 블록을 숨깁니다." },
	"hindsight.apiToken": {
		label: "Hindsight API 토큰",
		description: "인증이 필요한 Hindsight 서버용 Bearer 토큰입니다.",
	},
	"hindsight.apiUrl": {
		label: "Hindsight API URL",
		description: "Hindsight 서버 URL입니다(클라우드 또는 자체 호스팅).",
	},
	"hindsight.autoRecall": { label: "Hindsight 자동 회상", description: "각 세션의 첫 턴에 메모리를 회상합니다." },
	"hindsight.autoRetain": {
		label: "Hindsight 자동 보존",
		description: "N턴마다 및 세션 경계에서 대화 기록을 보존합니다.",
	},
	"hindsight.bankId": { label: "Hindsight 뱅크 ID", description: "메모리 뱅크 식별자입니다(기본값: 프로젝트 이름)." },
	"hindsight.bankIdPrefix": {
		label: "Hindsight 뱅크 ID 접두사",
		description: "자동 생성되는 메모리 뱅크 ID에 붙일 접두사입니다.",
	},
	"hindsight.bankMission": {
		label: "Hindsight 성찰 미션",
		description: "메모리 뱅크 생성 시 기록하는 성찰 미션으로, 해당 뱅크의 성찰 방향을 안내합니다.",
	},
	"hindsight.debug": {
		label: "Hindsight 디버그 로그",
		description: "Hindsight 메모리 백엔드의 디버그 로그를 출력합니다.",
	},
	"hindsight.globalScope": {
		label: "Hindsight 전역 범위",
		description:
			"retain과 learn이 scope: global을 사용해 프로젝트 태그 없이 메모리를 저장하고 모든 프로젝트에서 회상할 수 있게 합니다. global 또는 per-project-tagged 범위 설정이 필요합니다.",
	},
	"hindsight.mentalModelAutoSeed": {
		label: "Hindsight 멘탈 모델 자동 시드",
		description:
			"세션 시작 시 뱅크에 아직 없는 내장 멘탈 모델(project-conventions, project-decisions, user-preferences)을 자동으로 생성합니다.",
	},
	"hindsight.mentalModelMaxRenderChars": {
		label: "Hindsight 멘탈 모델 최대 렌더링 문자 수",
		description: "멘탈 모델을 지침에 렌더링할 때 허용되는 최대 문자 수입니다(기본값: 16000).",
	},
	"hindsight.mentalModelRefreshIntervalMs": {
		label: "Hindsight 멘탈 모델 새로고침 간격",
		description: "멘탈 모델을 다시 불러오는 간격입니다(밀리초, 기본값: 5분).",
	},
	"hindsight.mentalModelsEnabled": {
		label: "Hindsight 멘탈 모델",
		description:
			"시작 시 선별된 성찰 요약(멘탈 모델)을 개발자 지침으로 불러옵니다. 뱅크에 존재하는 모델만 읽으며 쓰기는 수행하지 않습니다. 내장 시드 세트를 자동 생성하려면 hindsight.mentalModelAutoSeed와 함께 사용하세요.",
	},
	"hindsight.recallBudget": {
		label: "Hindsight 회상 예산",
		description: "회상 깊이 수준입니다: low, mid 또는 high(기본값: mid).",
	},
	"hindsight.recallContextTurns": {
		label: "Hindsight 회상 컨텍스트 턴 수",
		description: "회상 쿼리를 구성할 때 포함할 최근 대화 턴 수입니다(기본값: 1).",
	},
	"hindsight.recallMaxQueryChars": {
		label: "Hindsight 회상 쿼리 최대 길이",
		description: "회상 쿼리의 최대 문자 수입니다(기본값: 800).",
	},
	"hindsight.recallMaxTokens": {
		label: "Hindsight 회상 토큰 상한",
		description: "주입할 회상 메모리의 최대 토큰 수입니다(기본값: 1024).",
	},
	"hindsight.recallTimeoutMs": {
		label: "Hindsight 회상 시간 초과",
		description: "Hindsight 회상 요청의 시간 초과입니다(밀리초, 기본값: 30000).",
	},
	"hindsight.recallTypes": {
		label: "Hindsight 회상 유형",
		description: "회상에 포함할 메모리 유형입니다(기본값: world, experience).",
	},
	"hindsight.reflectTimeoutMs": {
		label: "Hindsight 성찰 시간 초과",
		description: "Hindsight 성찰 요청의 시간 초과입니다(밀리초, 기본값: 120000).",
	},
	"hindsight.requestTimeoutMs": {
		label: "Hindsight 요청 시간 초과",
		description: "Hindsight 일반 요청의 시간 초과입니다(밀리초, 기본값: 30000).",
	},
	"hindsight.retainContext": {
		label: "Hindsight 보존 컨텍스트 태그",
		description: "보존되는 문서에 첨부할 컨텍스트 태그입니다(기본값: omp).",
	},
	"hindsight.retainEveryNTurns": {
		label: "Hindsight 보존 간격",
		description: "대화 기록을 보존할 턴 간격입니다(기본값: 3).",
	},
	"hindsight.retainMission": {
		label: "Hindsight 보존 미션",
		description: "메모리 뱅크 생성 시 기록하는 보존 미션으로, 대화 기록에서 추출할 메모리 기준을 안내합니다.",
	},
	"hindsight.retainMode": {
		label: "Hindsight 보존 모드",
		description: "full-session = 세션당 문서 1개 업서트, last-turn = 청크 분할 저장.",
	},
	"hindsight.retainOverlapTurns": {
		label: "Hindsight 보존 겹침 턴 수",
		description: "경계에서 컨텍스트가 유실되지 않도록 인접한 보존 청크 간에 겹쳐 저장할 턴 수입니다(기본값: 2).",
	},
	"hindsight.retainTimeoutMs": {
		label: "Hindsight 보존 시간 초과",
		description: "Hindsight 보존 요청의 시간 초과입니다(밀리초, 기본값: 60000).",
	},
	"hindsight.scoping": {
		label: "Hindsight 범위 지정",
		description:
			"global = 단일 공유 뱅크, per-project = cwd별 격리된 뱅크, per-project-tagged = 프로젝트 태그가 포함된 공유 뱅크로 회상 시 전역 및 프로젝트 메모리를 병합합니다.",
	},
	"ida.enabled": {
		label: "IDA Pro",
		description:
			"`read`로 읽은 실행 파일을 IDA Pro(idalib)로 열고 `ida` 도구를 활성화합니다. IDA가 설치되어 있지 않으면 적용되지 않습니다.",
	},
	"ida.idleCloseSec": {
		label: "IDA 유휴 닫기 시간 초과",
		description:
			"지정한 초 이상 유휴 상태인 IDA 데이터베이스를 저장하고 닫습니다(0 = 닫지 않음). 다시 열 때 exec 네임스페이스가 초기화됩니다.",
	},
	"ida.installDir": {
		label: "IDA 설치 디렉터리",
		description:
			"libidalib이 위치한 디렉터리로 IDADIR로 내보내집니다. 비워 두면 자동으로 감지합니다($IDADIR, ida-config.json, 표준 설치 경로).",
	},
	"ida.maxOpen": {
		label: "IDA 최대 동시 열기 수",
		description:
			"프로젝트당 동시에 열 수 있는 최대 IDA 데이터베이스 수입니다(omp ps의 omp.ida.* 데몬). 새 항목을 열면 가장 오래 사용되지 않은 유휴 데이터베이스를 저장하고 닫습니다.",
	},
	"ida.python": {
		label: "IDA Python",
		description: "ida_domain과 idapro를 임포트할 수 있는 Python 인터프리터입니다. 비워 두면 자동으로 감지합니다.",
	},
	"images.blockImages": { label: "이미지 차단", description: "이미지가 LLM 제공자로 전송되지 않도록 차단합니다." },
	"images.describeForTextModels": {
		label: "텍스트 모델용 이미지 설명",
		description:
			"비전을 지원하지 않는 모델에 이미지가 첨부되면 이미지를 버리는 대신 local:// 아래에 저장하고 비전 지원 모델의 설명을 주입합니다.",
	},
	"images.noAutoResize": {
		label: "원본 이미지 크기 유지",
		description:
			"모델 호환성을 위해 큰 이미지를 최대 1568px로 축소하지 않습니다. 첨부 이미지와 @file 이미지는 원본 크기를 유지하며, 제공자에 따라 거부될 수 있습니다. 확장 기능의 before_agent_start 페이로드 및 사용자 지정 메시지에서 온 이미지는 그대로 크기 제한이 적용됩니다. 확장 기능 컨텍스트 훅이 추가한 이미지는 크기가 조정되지 않지만, 모델이 디코딩할 수 없는 WebP는 활성화 시 전체 크기로 다시 인코딩됩니다.",
	},
	"images.questionRouting": {
		label: "이미지 질문 및 녹음 전사 라우팅",
		description:
			"read의 ?q= 이미지 질문에 응답하고 녹음의 :transcript를 작성할 모델을 선택합니다. 자동은 이미지를 비전 역할, 기본 역할, 활성 모델, 그다음 다른 제공자의 사용 가능한 비전 모델 순으로 보내고, 녹음은 활성 모델로 보내거나 사용자가 비전·기본 역할에 지정한 모델만 사용합니다. 활성 모델 전용은 현재 모델만 사용하며 처리할 수 없으면 실패합니다.",
	},
	"images.questionTimeoutMs": {
		label: "이미지 질문 및 전사 시간 초과",
		description:
			"read의 ?q= 이미지 질문 및 :transcript 처리에 사용되는 모델 호출의 요청당 시간 초과(밀리초)입니다. 제공자가 멈추면 수동 중단까지 대기하지 않고 빠르게 시간 초과 오류를 반환합니다. 0으로 설정하면 시간 초과를 비활성화합니다.",
	},
	"images.urls.backends": {
		label: "이미지 URL 백엔드",
		description: "제공자 접근을 위해 이미지를 게시할 때 순서대로 시도할 대상 목록입니다.",
	},
	"images.urls.bindHost": {
		label: "이미지 URL 바인딩 호스트",
		description: "blob 서버가 바인딩할 호스트입니다. 터널용은 loopback, 직접 제공용은 0.0.0.0을 사용합니다.",
	},
	"images.urls.command": {
		label: "이미지 업로드 명령",
		description:
			"command 백엔드용 argv 템플릿입니다. {file}은 이미지 경로이며 {mime}/{ext}는 선택 사항입니다. stdout에 마지막으로 출력된 URL을 사용합니다(예: pasta -b -f {file}).",
	},
	"images.urls.credentials": {
		label: "이미지 URL 백엔드 자격 증명",
		description: "각 게시 백엔드에서 사용하는 자격 증명입니다. UI에서는 값이 숨겨집니다.",
	},
	"images.urls.enabled": {
		label: "이미지를 URL로 제공",
		description:
			"전송할 이미지를 구성된 백엔드 체인을 통해 게시하고, URL 가져오기를 지원하는 제공자에 인라인 base64 대신 짧은 URL을 보냅니다. 모든 백엔드나 제공자 가져오기가 실패하면 자동으로 인라인 전송으로 폴백합니다.",
	},
	"images.urls.options": {
		label: "이미지 URL 백엔드 옵션",
		description: "각 게시 백엔드에서 사용하는 JSON 옵션입니다.",
	},
	"images.urls.publicBaseUrl": {
		label: "이미지 URL 공개 기본 주소",
		description: "blob 서버 앞단의 외부 접근 가능한 기본 URL입니다(ssh는 필수, direct는 선택).",
	},
	"images.urls.sshRemotePort": {
		label: "이미지 URL SSH 원격 포트",
		description: "웹 서버가 프록시할 ssh 리버스 포워딩의 원격 수신 포트입니다.",
	},
	"images.urls.sshTarget": {
		label: "이미지 URL SSH 대상",
		description: "ssh 리버스 포워딩을 연결할 user@host 대상입니다.",
	},
	"images.urls.ttlHours": {
		label: "이미지 URL 유효 기간 (시간)",
		description:
			"로컬에서 호스팅되는 이미지 URL의 제공 기간으로, 대화에서 마지막으로 전송한 시점부터 계산합니다. 대화를 재개하면 같은 링크의 기간이 다시 연장됩니다. 0이면 브로커가 실행되는 동안 링크가 유지됩니다.",
	},
	includeModelInPrompt: {
		label: "프롬프트에 모델 포함",
		description: "에이전트가 자신이 사용 중인 모델을 알 수 있도록 시스템 프롬프트에 활성 모델 식별자를 포함합니다.",
	},
	includeWorkspaceTree: {
		label: "워크스페이스 트리 포함",
		description:
			"시스템 프롬프트에 워크스페이스 디렉터리 트리를 표시합니다. 경고: 파일이 수정될 때 세션 간 프롬프트 캐시가 무효화될 수 있습니다.",
	},
	inlineToolDescriptors: {
		label: "인라인 도구 설명자",
		description:
			"시스템 프롬프트에 전체 도구 설명자를 포함하고 제공자 도구 스키마에서 최상위/중첩 설명을 제거해 설명 텍스트를 한 번만 전송합니다. Auto는 Gemini 모델에서만 활성화하고 그 외 모델에서는 비활성화합니다.",
	},
	"input.bareExitOnEmptySession": {
		label: "빈 세션에서 바로 종료",
		description:
			"첫 메시지 전에 `exit`, `quit`, `q`(대소문자 무관)만 입력해 제출하면 모델에 요청하지 않고 바로 종료합니다.",
	},
	"input.bareSlashCommands": {
		label: "슬래시 없는 명령",
		description:
			"앞의 `/` 없이 명령 이름만 정확히 제출하면(예: `model`, `compact`) 해당 슬래시 명령을 실행합니다. 세션에 이미 메시지가 있으면 Enter를 두 번 눌러 확인합니다.",
	},
	"input.confirmClear": {
		label: "입력 지우기 확인",
		description:
			"내용이 있는 입력창에서 Ctrl+C를 눌러 지울 때의 동작입니다. 즉시 지우기, 두 번 누르기, 또는 확인 프롬프트 표시 중에서 선택합니다.",
	},
	"input.confirmExit": {
		label: "종료 확인",
		description:
			"빈 입력창에서 Ctrl+D를 눌러 종료할 때의 동작입니다. 즉시 종료, 짧은 시간 내 두 번 누르기, 또는 확인 프롬프트 표시 중에서 선택합니다.",
	},
	"input.confirmInterrupt": {
		label: "턴 중단 확인",
		description:
			"주 에이전트가 실행 중일 때 Esc를 누르면 현재 턴을 중지하기 전에 먼저 확인을 요청합니다. 중지 버튼은 항상 즉시 중단합니다.",
	},
	interruptMode: { label: "중단 모드", description: "스티어링 메시지가 도구 실행을 중단하는 시점을 지정합니다." },
	"irc.timeoutMs": {
		label: "IRC 시간 초과",
		description:
			"hub 메시지 대기(및 send await:true)의 기본 시간 초과입니다(밀리초). 0은 시간 초과를 비활성화합니다.",
	},
	"isolation.backend": {
		label: "격리 백엔드",
		description: "서브에이전트 격리와 워크트리 복제에 사용할 백엔드입니다.",
	},
	"judgment.attemptTimeoutMs": {
		label: "판단 모델 시도 시간 초과 (ms)",
		description:
			"대체 모델이 구성된 경우 판단 모델이 이 시간(기본값: 3000ms) 내에 응답하지 않으면 대체 모델로 전환하고 시간 초과된 경로를 잠시 건너뜁니다.",
	},
	"julia.interpreter": {
		label: "Julia 인터프리터",
		description: "정확한 Julia 실행 파일의 선택적 경로입니다. 설정하면 자동 Julia 런타임 감지를 건너뜁니다.",
	},
	"launch.enabled": {
		label: "서비스",
		description: "공유 장기 실행 프로젝트 프로세스를 위한 이름 지정 bash 서비스와 proc:// 감독 기능을 활성화합니다.",
	},
	"live.apiKey": {
		label: "실시간 엔드포인트 API 키",
		description: "실시간 엔드포인트로만 전송되는 Bearer 키입니다(리터럴 문자열, 환경 변수 이름 또는 !명령어).",
	},
	"live.endpoint": {
		label: "실시간 엔드포인트",
		description:
			"Codex 대신 실시간 음성에 사용할 OpenAI Realtime WebRTC 호환 서버의 기본 URL입니다(예: http://127.0.0.1:8080/v1). 비워 두면 Codex를 사용합니다.",
	},
	"live.sleepPrevention": {
		label: "실시간 음성 절전 방지",
		description:
			"대기 및 턴 간격을 포함해 실시간 음성 세션 전체 동안 시스템 절전을 방지합니다. 수동 화면 잠금은 정상적으로 동작합니다.",
	},
	"live.voice": {
		label: "실시간 음성",
		description:
			"실시간 음성 세션의 목소리(ID 또는 이름)입니다. 비워 두면 ChatGPT 계정에 선택된 음성을 사용합니다(Stencil Cloud: marin, Grok Voice: eve). Stencil Cloud 및 사용자 지정 엔드포인트에서는 다른 이름도 지정할 수 있으며, Grok Voice는 지원하지 않는 이름일 때 eve로 대체합니다.",
	},
	"loop.conditionTimeoutMs": {
		label: "루프 조건 시간 초과 (ms)",
		description:
			"`/loop --while` / `--until` 조건 명령이 손상된 것으로 간주하고 루프를 중지하기 전까지 기다릴 최대 시간입니다. 0으로 설정하면 무기한 대기합니다.",
	},
	"loop.mode": {
		label: "루프 모드",
		description: "/loop 반복 사이에서 프롬프트를 다시 제출하기 전에 수행할 동작입니다.",
	},
	"lsp.diagnosticsDeduplicate": {
		label: "진단 중복 제거",
		description: "파일에 대해 이미 표시된 편집 후 LSP 진단을 숨기고, 새로 추가되거나 변경된 진단만 표시합니다.",
	},
	"lsp.diagnosticsOnEdit": { label: "편집 시 진단", description: "코드 파일 편집 후 LSP 진단을 반환합니다." },
	"lsp.diagnosticsOnWrite": { label: "쓰기 시 진단", description: "코드 파일 쓰기 후 LSP 진단을 반환합니다." },
	"lsp.enabled": {
		label: "LSP",
		description:
			"언어 서버 통합 기능입니다(lsp 도구, 쓰기/편집 시 진단, 쓰기 시 서식 지정. --no-lsp로 해당 실행에서 비활성화 가능).",
	},
	"lsp.formatOnWrite": {
		label: "쓰기 시 서식 지정",
		description: "코드 파일 쓰기 후 LSP를 사용해 자동으로 서식을 지정합니다.",
	},
	"lsp.lazy": {
		label: "LSP 지연 시작",
		description:
			"세션 시작 시가 아니라 처음 사용할 때(lsp 도구 호출 또는 일치하는 파일 형식 편집 시) 언어 서버를 시작합니다.",
	},
	"lsp.localBinaries": {
		label: "프로젝트 로컬 LSP 바이너리 우선 사용",
		description:
			"시스템 PATH보다 프로젝트 디렉터리(node_modules/.bin, .venv/bin, venv/bin, vendor/bundle/bin, bin 등)의 언어 서버 실행 파일을 우선 해석합니다. 끄면 PATH에서만 찾으며 프로젝트 설정으로 이 옵션을 재정의할 수 없습니다.",
	},
	"lsp.projectConfig": {
		label: "프로젝트 LSP 구성",
		description:
			"프로젝트 디렉터리(워크스페이스의 lsp.json/.lsp.*, .omp/ 및 .claude/ 구성 디렉터리, 프로젝트 플러그인)에서 언어 서버 정의를 불러옵니다. 끄면 사용자 수준 구성만 로드되며 프로젝트 설정으로 이 옵션을 재정의할 수 없습니다.",
	},
	"lsp.requestTimeout": {
		label: "요청 시간 초과",
		description:
			"에이전트가 시간 초과를 지정하지 않았을 때 언어 서버의 진단, 호버 등의 응답을 기다릴 초 수입니다. 편집 후 지연 진단도 최소 이 시간만큼 대기합니다. 콜드 스타트가 느린 서버는 값을 높이세요. lsp 도구의 timeout 인수로 호출마다 값을 늘리거나 줄일 수 있습니다.",
	},
	"lsp.shared": {
		label: "공유 언어 서버",
		description:
			"프로젝트별 데몬 브로커를 통해 언어 서버를 시작합니다. 각 연결은 자체 서버를 사용하며, 프로젝트에서 다른 omp 인스턴스가 실행 중이면 해제된 서버가 웜 상태로 유지되어 다음 연결에서 콜드 스타트 없이 재사용합니다(사용할 수 없으면 개별 서버로 폴백).",
	},
	"lsp.workspaceDiagnostics": {
		label: "워크스페이스 전체 진단",
		description:
			'file이 "*"인 LSP 진단에서 프로젝트 검사기(cargo check, npx tsc --noEmit, go build, pyright) 실행을 허용합니다. 이 작업은 프로젝트 코드와 구성을 실행하며 프로젝트 설정으로 재정의할 수 없습니다.',
	},
	"magicKeywords.chillax": {
		label: "chillax 키워드",
		description:
			"단독으로 chillax를 입력하면 사고 강도를 모델의 최소 수준으로 낮추고(메시지별 강도를 지원하는 모델은 턴 도중에도 적용) 숨겨진 안내를 추가합니다.",
	},
	"magicKeywords.enabled": {
		label: "매직 키워드",
		description:
			"단독으로 입력한 ultrathink, orchestrate, workflowz, jevify 키워드에 대해 숨겨진 안내를 활성화합니다.",
	},
	"magicKeywords.jevify": {
		label: "jevify 키워드",
		description: "단독으로 입력한 jevify가 숨겨진 일괄 judge 분류 안내를 추가하도록 허용합니다.",
	},
	"magicKeywords.orchestrate": {
		label: "orchestrate 키워드",
		description: "단독으로 입력한 orchestrate가 숨겨진 다중 에이전트 오케스트레이션 안내를 추가하도록 허용합니다.",
	},
	"magicKeywords.ultrathink": {
		label: "ultrathink 키워드",
		description: "단독으로 입력한 ultrathink가 최대 자동 사고 수준을 요청하고 숨겨진 안내를 추가하도록 허용합니다.",
	},
	"magicKeywords.workflow": {
		label: "workflow 키워드",
		description: "단독으로 입력한 workflowz가 숨겨진 eval 워크플로 안내를 추가하도록 허용합니다.",
	},
	"marketplace.autoUpdate": {
		label: "마켓플레이스 자동 업데이트",
		description: "시작 시 플러그인 업데이트를 확인합니다.",
	},
	"mcp.builtinTransforms": {
		label: "MCP 내장 대체",
		description:
			"omp의 자체 도구가 대체하는 인식된 MCP 서버를 건너뜁니다(예: eval이 JavaScript를 실행할 때 Codex의 node_repl).",
	},
	"mcp.enableProjectConfig": {
		label: "MCP 프로젝트 설정",
		description: "프로젝트 루트에서 .mcp.json 또는 mcp.json을 불러옵니다.",
	},
	"mcp.evalNamespaces": {
		label: "MCP Eval 네임스페이스",
		description:
			"각 MCP 서버를 최상위 도구나 xd:// 도구 대신 eval 전역 객체(예: github.create_issue(...))로 노출합니다.",
	},
	"mcp.idleStopMinutes": {
		label: "MCP 유휴 중지",
		description: "지정한 분 동안 사용하지 않은 공유 MCP 서버를 중지합니다. 다음 요청 시 다시 시작됩니다.",
	},
	"mcp.notificationDebounceMs": {
		label: "MCP 알림 디바운스",
		description: "MCP 리소스 업데이트를 대화에 주입하기 전에 모아서 처리하는 디바운스 대기 시간(밀리초)입니다.",
	},
	"mcp.notifications": {
		label: "MCP 업데이트 주입",
		description: "MCP 리소스 업데이트를 에이전트 대화에 주입합니다.",
	},
	"mcp.renderMarkdownResults": {
		label: "MCP Markdown 결과",
		description: "JSON이 아닌 MCP 텍스트 결과를 대화 기록에 Markdown으로 렌더링합니다.",
	},
	"mcp.shared": {
		label: "공유 MCP 서버",
		description:
			"데몬을 통해 MCP 서버를 실행해 모든 omp 인스턴스가 서버당 하나의 프로세스와 캐시된 도구 카탈로그를 공유합니다. 세션을 유지하는 서버는 인스턴스당 하나의 프로세스를 유지합니다(사용할 수 없으면 개별 서버로 폴백).",
	},
	"mcp.startupTimeoutMs": {
		label: "MCP 시작 대기 시간",
		description: "초기 MCP 도구 검색을 기다릴 밀리초입니다. 0이면 연결이 안정될 때까지 기다립니다.",
	},
	"memories.enabled": {
		label: "로컬 메모리 (레거시)",
		description:
			"이전 버전 호환 마이그레이션을 위해서만 유지되는 레거시 로컬 메모리 스위치입니다. 대신 memory.backend를 사용하세요.",
	},
	"memories.fallbackTokenLimit": {
		label: "대체 토큰 한도",
		description: "모델의 컨텍스트 윈도우 크기를 알 수 없을 때 사용하는 기본 토큰 한도입니다(기본값: 16000).",
	},
	"memories.maxRawMemoriesForGlobal": {
		label: "전역 통합용 최대 원본 메모리 수",
		description: "전역 통합을 트리거하기 전 허용되는 최대 원본 메모리 항목 수입니다(기본값: 200).",
	},
	"memories.maxRolloutAgeDays": {
		label: "추출 대상 세션 최대 경과 일수",
		description: "메모리 추출에 포함할 세션의 최대 경과 일수입니다(기본값: 30).",
	},
	"memories.maxRolloutsPerStartup": {
		label: "시작당 최대 추출 배치 수",
		description: "한 번 시작할 때 실행할 최대 메모리 추출 배치 수입니다(기본값: 64).",
	},
	"memories.minRolloutIdleHours": {
		label: "추출 대상 세션 최소 유휴 시간",
		description: "메모리 추출에 포함되기 위해 세션이 유휴 상태로 있어야 하는 최소 시간입니다(기본값: 12).",
	},
	"memories.phase1InputTokenLimit": {
		label: "1단계 입력 토큰 한도",
		description: "1단계 스레드별 입력의 토큰 한도입니다(기본값: 4000).",
	},
	"memories.phase2HeartbeatSeconds": {
		label: "2단계 하트비트 간격",
		description: "2단계 실행 중 하트비트 간격입니다(초, 기본값: 30).",
	},
	"memories.phase2LeaseSeconds": {
		label: "2단계 임대 시간",
		description: "2단계(전역 통합) 작업의 임대 시간입니다(초, 기본값: 180).",
	},
	"memories.phase2RetryDelaySeconds": {
		label: "2단계 재시도 지연",
		description: "2단계 실패 후 재시도 지연 시간입니다(초, 기본값: 180).",
	},
	"memories.rolloutPayloadPercent": {
		label: "추출 페이로드 컨텍스트 비율",
		description: "단일 추출 배치 입력이 모델 컨텍스트 윈도우에서 차지할 수 있는 최대 비율입니다(기본값: 0.7).",
	},
	"memories.stage1Concurrency": {
		label: "1단계 동시성",
		description: "1단계(스레드별 추출)의 동시 실행 작업 수입니다(기본값: 8).",
	},
	"memories.stage1LeaseSeconds": {
		label: "1단계 임대 시간",
		description: "1단계 추출 작업의 임대 시간입니다(초, 기본값: 120).",
	},
	"memories.stage1RetryDelaySeconds": {
		label: "1단계 재시도 지연",
		description: "1단계 실패 작업의 재시도 지연 시간입니다(초, 기본값: 120).",
	},
	"memories.summaryInjectionTokenLimit": {
		label: "메모리 요약 주입 토큰 한도",
		description: "세션에 주입할 메모리 요약의 최대 토큰 수입니다(기본값: 5000).",
	},
	"memories.threadScanLimit": {
		label: "스레드 스캔 한도",
		description: "시작 시 메모리 추출 후보로 스캔할 최대 세션 스레드 수입니다(기본값: 300).",
	},
	"memory.backend": {
		label: "메모리 백엔드",
		description:
			"끄기, 로컬 요약 파이프라인, Mnemopi SQLite, Hindsight 원격 메모리 또는 Sharpshooter 중에서 선택합니다.",
	},
	minP: { label: "Min P", description: "최소 확률 임계값입니다(0–1, -1 = 제공자 기본값)." },
	"mnemopi.autoRecall": { label: "Mnemopi 자동 회상", description: "각 세션의 첫 턴에 로컬 메모리를 회상합니다." },
	"mnemopi.autoRetain": {
		label: "Mnemopi 자동 보존",
		description: "완료된 대화 턴을 로컬 Mnemopi 메모리에 보존합니다.",
	},
	"mnemopi.bank": {
		label: "Mnemopi 뱅크",
		description:
			"선택적인 공유 뱅크 기본 이름입니다. 프로젝트별 모드에서는 이를 바탕으로 프로젝트 로컬 뱅크를 파생합니다.",
	},
	"mnemopi.dbPath": {
		label: "Mnemopi DB 경로",
		description:
			"선택적 SQLite DB 경로입니다. 앞의 ~는 홈 디렉터리를 의미하며, 비워 두면 기본 에이전트 메모리 디렉터리를 사용합니다.",
	},
	"mnemopi.debug": { label: "Mnemopi 디버그 로그", description: "Mnemopi 메모리 백엔드의 디버그 로그를 출력합니다." },
	"mnemopi.embeddingApiKey": {
		label: "Mnemopi 임베딩 API 키",
		description: "Mnemopi에 전달할 선택적 임베딩 API 키입니다.",
	},
	"mnemopi.embeddingApiUrl": {
		label: "Mnemopi 임베딩 API URL",
		description: "Mnemopi에 전달할 선택적 OpenAI 호환 임베딩 엔드포인트입니다.",
	},
	"mnemopi.embeddingInputType": {
		label: "Mnemopi 임베딩 입력 유형",
		description:
			"임베딩 API 요청 시 input_type(검색용 query, 저장된 메모리용 passage)을 함께 전송합니다. NVIDIA NIM 비대칭 임베더에서 필요합니다.",
	},
	"mnemopi.embeddingModel": {
		label: "Mnemopi 임베딩 모델",
		description:
			"고급 설정: 변형 설정을 재정의하는 명시적 임베딩 모델 ID입니다. 비워 두면 mnemopi.embeddingVariant를 사용합니다.",
	},
	"mnemopi.embeddingQueryPrefix": {
		label: "Mnemopi 임베딩 쿼리 접두사",
		description:
			"명령어 튜닝 임베더(Qwen3-Embedding, E5)를 위해 임베딩 전 검색 쿼리 앞에 추가하는 텍스트입니다. 저장된 메모리는 변경 없이 임베딩됩니다.",
	},
	"mnemopi.embeddingVariant": {
		label: "임베딩 모델 변형",
		description:
			"로컬 임베딩 모델 계열입니다. en은 영어에 더 강한 모델, multilingual은 다국어 모델입니다. 이 설정을 변경하면 다음 시작 시 기존 메모리 임베딩을 다시 생성합니다.",
	},
	"mnemopi.enhancedRecall": {
		label: "Mnemopi 향상된 검색",
		description:
			"동일한 옵션으로 반복되거나 유사한 쿼리의 검색 결과를 캐시합니다. 메모리에 쓰기가 발생하면 캐시가 초기화됩니다.",
	},
	"mnemopi.injectionTokenLimit": {
		label: "Mnemopi 주입 토큰 한도",
		description: "프롬프트에 주입할 검색된 메모리의 최대 토큰 수입니다(기본값 5000).",
	},
	"mnemopi.llmApiKey": {
		label: "Mnemopi LLM API 키",
		description: "Mnemopi 원격 모드에 사용할 선택적 LLM API 키입니다.",
	},
	"mnemopi.llmBaseUrl": {
		label: "Mnemopi LLM 기본 URL",
		description: "Mnemopi 원격 모드에 사용할 선택적 OpenAI 호환 LLM 엔드포인트입니다.",
	},
	"mnemopi.llmMode": {
		label: "Mnemopi LLM 모드",
		description:
			"LLM 미사용, 온라인 소형 모델(/models의 TINY 역할, 없으면 @smol), 또는 원격 OpenAI 호환 엔드포인트 중에서 선택합니다.",
	},
	"mnemopi.llmModel": {
		label: "Mnemopi LLM 모델",
		description: "Mnemopi 원격 모드에 사용할 선택적 LLM 모델 이름입니다.",
	},
	"mnemopi.noEmbeddings": {
		label: "Mnemopi 임베딩 비활성화",
		description: "벡터 임베딩 대신 결정론적인 FTS 전용 검색을 강제합니다.",
	},
	"mnemopi.polyphonicRecall": {
		label: "Mnemopi 다중 채널 검색",
		description:
			"그래프, 사실, 벡터, 시간 축의 신호를 통합 검색하여 키워드가 일치하지 않아도 연결된 메모리가 검색되도록 합니다.",
	},
	"mnemopi.proactiveLinking": {
		label: "Mnemopi 능동적 연결",
		description: "새 메모리가 저장되는 즉시 에피소드 그래프에 반영하여 관련 엔티티 및 메모리와 연결합니다.",
	},
	"mnemopi.recallContextTurns": {
		label: "Mnemopi 검색 컨텍스트 턴 수",
		description: "메모리 검색 쿼리를 구성할 때 포함할 최근 대화 턴 수입니다(기본값 3).",
	},
	"mnemopi.recallLimit": {
		label: "Mnemopi 검색 항목 한도",
		description: "한 번의 검색에서 반환할 최대 메모리 항목 수입니다(기본값 8).",
	},
	"mnemopi.recallMaxQueryChars": {
		label: "Mnemopi 검색 쿼리 최대 길이",
		description: "메모리 검색 쿼리의 최대 글자 수입니다(기본값 4000).",
	},
	"mnemopi.recallRelevance": {
		label: "Mnemopi 검색 관련성 검증",
		description:
			"자동으로 검색된 각 메모리를 주입하기 전에 해당 메모리가 작업과 관련이 있는지 judge 모델 역할에 확인을 요청합니다.",
	},
	"mnemopi.retainEveryNTurns": {
		label: "Mnemopi 저장 간격",
		description: "대화 기록을 메모리에 저장하는 턴 간격입니다(기본값 4).",
	},
	"mnemopi.scoping": {
		label: "Mnemopi 범위",
		description:
			"global은 하나의 공유 메모리 뱅크를, per-project는 cwd별 격리된 뱅크를, per-project-tagged는 프로젝트 로컬 쓰기와 전역 검색 가시성을 사용합니다.",
	},
	"model.loopGuard.checkAssistantContent": {
		label: "루프 가드 본문 검사",
		description: "사고 로그뿐 아니라 어시스턴트의 일반 텍스트 메시지에도 루프 가드를 적용합니다.",
	},
	"model.loopGuard.enabled": {
		label: "루프 가드",
		description: "모델의 추론 및 본문 출력에 대한 자동 스트림 루프 감지를 활성화합니다.",
	},
	"model.loopGuard.toolCallReminder": {
		label: "루프 가드 도구 호출 알림",
		description:
			"Gemini 추론 스트림이 도구를 호출하지 않고 계획 헤더만 여러 번 연속 출력할 때 스트림을 중단하고 도구 호출을 유도하는 알림을 주입합니다(루프 가드 필요).",
	},
	"model.toolCallLoopGuard.enabled": {
		label: "도구 호출 루프 가드",
		description: "여러 턴에 걸쳐 동일한 도구 호출이 연속 발생하는 것을 감지하고 교정 스티어링을 주입합니다.",
	},
	"model.toolCallLoopGuard.exemptTools": {
		label: "도구 호출 루프 제외 도구",
		description:
			"턴 간 루프 가드를 트리거하지 않고 연속 반복할 수 있는 도구 이름 또는 쓰기 디스패치의 xd:// 장치 이름(예: mcp__peers_wait)입니다.",
	},
	"model.toolCallLoopGuard.threshold": {
		label: "도구 호출 루프 임계값",
		description: "교정 스티어링을 주입하기 전까지 허용되는 연속 동일 도구 호출 횟수입니다.",
	},
	modelPresets: {
		label: "모델 프리셋",
		description: "이름이 지정된 모델 프리셋 매핑입니다. /modelpreset 명령 및 모델 허브에서 관리합니다.",
	},
	modelProviderOrder: { label: "제공자 표시 순서", description: "모델 선택기에서 제공자가 표시되는 순서입니다." },
	modelRoleStorage: {
		label: "모델 역할 저장 위치",
		description: "모델 역할 편집이 적용되는 범위와 프리셋 전환 시 시작 프리셋을 함께 변경할지 설정합니다.",
	},
	modelRoles: {
		label: "모델 역할 할당",
		description: "각 역할(default, smol, slow, advisor 등)과 모델 선택기의 매핑입니다.",
	},
	modelTags: { label: "모델 태그", description: "사용자 지정 모델 태그의 이름, 색상 및 표시 여부 설정입니다." },
	omitThinking: {
		label: "사고 요약 생략",
		description: "지원되는 경우 업스트림 제공자가 응답에서 사고 요약을 완전히 생략하도록 지시합니다.",
	},
	"out.enabled": {
		label: "Out",
		description:
			"에이전트가 턴을 종료하지 않고 out://에 기록하여 작업 도중 응답처럼 표시할 수 있게 합니다. 미설정 시 대화형 TUI에서는 활성화되고, print·RPC·ACP에서는 비활성화됩니다.",
	},
	"ovnfs.path": {
		label: "ovnfs 실행 파일",
		description:
			"ovnfs 실행 파일 경로입니다. 미설정 시 PATH에서 `ovnfs`를 찾습니다. 실행 파일이 발견되면 모든 별도 사본에 ovnfs 체크아웃(크기와 무관하게 약 1초 만에 준비되는 폴더의 copy-on-write 뷰)이 사용됩니다. 시스템 프롬프트는 에이전트가 Git 워크트리나 복제 대신 체크아웃을 열도록 안내하며, `isolation.backend`가 auto이면 격리된 서브에이전트(허용 시)가 네이티브 클론 대신 체크아웃에서 실행되고 `/wt`는 연결된 워크트리 대신 체크아웃으로 세션을 이동합니다.",
	},
	"paste.largeMenuThreshold": {
		label: "대용량 붙여넣기 메뉴",
		description:
			"붙여넣은 내용이 이 줄 수 이상일 때 코드 블록으로 감싸기, XML 태그로 감싸기 또는 파일로 저장하기 메뉴를 표시합니다. 0으로 설정하면 메뉴를 비활성화합니다(대용량 붙여넣기는 여전히 [Paste] 표시로 접힙니다).",
	},
	personality: { label: "성격", description: "시스템 프롬프트의 성격 블록에 반영되는 대화 스타일입니다." },
	"plan.autosave": {
		label: "계획 자동 저장",
		description: "계획 모드가 완료되면 승인된 계획을 디스크에 자동으로 저장합니다.",
	},
	"plan.autosaveDir": {
		label: "자동 저장 디렉터리",
		description:
			"자동 저장된 계획을 보관할 디렉터리입니다. ~, 절대 경로, cwd 기준 상대 경로를 지원합니다. 비워 두면 <project>/.omp/plans/를 사용합니다.",
	},
	"plan.defaultOnStartup": {
		label: "계획 모드로 시작",
		description: "새 세션을 시작할 때마다 자동으로 계획 모드로 진입합니다.",
	},
	"plan.enabled": {
		label: "계획 모드",
		description: "실행 전에 읽기 전용 탐색 및 계획을 수행하는 계획 모드를 활성화합니다.",
	},
	"power.sleepPrevention": {
		label: "절전 방지",
		description:
			"에이전트가 턴을 실행하는 동안 시스템이 절전 모드로 전환되지 않도록 방지합니다. 백그라운드 작업을 대기 중인 유휴 세션에서는 유지되지 않습니다. 각 수준은 누적 적용되어 하위 수준의 모든 플래그를 포함합니다.",
	},
	presencePenalty: {
		label: "존재 페널티",
		description: "이미 등장한 토큰이 다시 나타날 때 적용하는 페널티입니다(-1 = 제공자 기본값).",
	},
	"prewalk.auto": {
		label: "자동 Prewalk",
		description:
			"'judge' 역할로 해석된 네이티브 판정 모델에 새 최상위 사용자 작업의 어려운 추론이 초반에 집중되는지 질의합니다. 네이티브 판정 모델이 필요하며 없으면 분류하지 않습니다. 'Prewalk 활성화'와 독립적으로 동작합니다.",
	},
	"prewalk.autoTarget": {
		label: "자동 Prewalk 대상",
		description: "자동 Prewalk가 첫 편집/쓰기 시 작업을 인계할 모델 또는 역할입니다(기본값 '@smol').",
	},
	"prewalk.enabled": {
		label: "Prewalk 활성화",
		description:
			"현재 활성 모델로 시작한 뒤, 계획 안내의 할 일 목록이 생성된 후 첫 편집/쓰기 시점에 빠르고 저렴한 모델(기본값 'smol' 역할)로 전환합니다. 고성능 모델이 계획을 세우고 할 일을 확정한 뒤 구현을 시작하고 인계합니다. --prewalk / --no-prewalk로 세션별로 재정의할 수 있습니다.",
	},
	"prewalk.escalateTimeoutMs": {
		label: "에스컬레이션 판정 시간 초과 (ms)",
		description:
			"Auto Prewalk 에스컬레이션 모드가 판정 모델 응답을 기다리는 시간(밀리초, 기본값 1000)입니다. 시간 초과 시 현재 모델로 작업을 계속합니다.",
	},
	"prewalk.from": {
		label: "Prewalk 계획 모델",
		description: "/prewalk restart 실행 시 계획을 위해 되돌아갈 모델 또는 역할입니다(기본값 '@default').",
	},
	"prewalk.into": {
		label: "Prewalk 대상",
		description:
			"/prewalk, /prewalk restart, 'Prewalk 활성화', --prewalk에서 첫 편집/쓰기 시 작업을 인계할 모델 또는 역할입니다(기본값 '@smol'). 자동 Prewalk는 별도 대상을 사용합니다.",
	},
	proseOnlyThinking: {
		label: "텍스트 전용 사고 요약",
		description: "사고 요약에서 코드 블록을 생략하고 말줄임표로 대체합니다.",
	},
	"providers.anthropic.cacheKeepalive": {
		label: "Anthropic 캐시 유지",
		description:
			"활성 세션 동안 Claude 구독의 1시간 프롬프트 캐시를 30초마다 갱신합니다(계정에서 `cache-keepalive-2026-09-03` 베타를 지원하는 경우). 갱신을 활성화하면 캐시는 마지막 요청 후 1시간이 아니라 마지막 갱신 후 약 5분 뒤에 만료됩니다.",
	},
	"providers.anthropic.serverSideFallback": {
		label: "Anthropic 서버 측 폴백 (Fable 5)",
		description:
			"Claude Fable 5 / Mythos 5 요청이 Anthropic 안전 분류기에 의해 차단되면 서버 측에서 Claude Opus 5로 재시도합니다(Anthropic `server-side-fallback-2026-06-01` 베타). 선택 기능이며, 꺼 두면 모든 요청에서 기존 동작을 유지합니다.",
	},
	"providers.anthropic.slowMode": {
		label: "Anthropic 저속 모드",
		description:
			"Anthropic 구독의 저우선순위 채널입니다. auto 설정 시 Claude 구독이 5시간 한도에 도달하고 Anthropic이 해당 채널을 제공하면 자동으로 전환됩니다. Anthropic 모델에서 /slow on|off로 직접 전환할 수도 있습니다.",
	},
	"providers.antigravityEndpoint": {
		label: "Antigravity 엔드포인트 모드",
		description: "google-antigravity 제공자(채팅, 검색, 이미지, 탐색)의 엔드포인트 라우팅 전략입니다.",
	},
	"providers.autoThinkingMaxEffort": {
		label: "자동 사고 상한",
		description:
			"`auto` 분류기가 선택할 수 있는 최대 사고 강도입니다. `xhigh`는 최고 단계보다 한 단계 아래로 제한하여 명시적인 `ultrathink`만 `max`에 도달하게 하며, `max`는 분류기가 예외적이라고 판단한 턴에 대해 이를 지원하는 모델의 최고 단계를 사용할 수 있게 합니다.",
	},
	"providers.autoThinkingModel": {
		label: "자동 사고 모델",
		description:
			"`auto` 사고 수준에 사용할 난이도 분류기입니다. 기본 온라인 모델(/models의 TINY 역할, 없으면 smol) 또는 로컬 온디바이스 모델을 선택할 수 있습니다.",
	},
	"providers.cacheRetention": {
		label: "프롬프트 캐시 보존 시간",
		description:
			"프롬프트 캐시 보존을 지원하는 제공자(Anthropic, Bedrock, OpenRouter, OpenAI)에 전달할 캐시 보존 정책입니다.",
	},
	"providers.cacheWarming": {
		label: "캐시 워밍",
		description:
			"마지막 요청의 프롬프트 캐시 항목이 만료되기 직전에 갱신합니다(Anthropic은 max_tokens 0 사전 워밍, 그 외에는 1토큰 재생).",
	},
	"providers.cacheWarmingCompactPercent": {
		label: "캐시 브리지 압축 비율",
		description:
			"긴 도구 호출을 압축으로 이어갈 수 있는 최소 컨텍스트 윈도우 점유율입니다. 이 값과 토큰 한도 중 더 낮은 기준이 적용됩니다.",
	},
	"providers.cacheWarmingCompactTokens": {
		label: "캐시 브리지 압축 토큰 수",
		description:
			"긴 도구 호출을 압축으로 이어갈 수 있는 최소 프롬프트 토큰 수입니다. 이 값과 컨텍스트 윈도우 비율 중 더 낮은 기준이 적용됩니다.",
	},
	"providers.cacheWarmingStrategy": {
		label: "캐시 워밍 전략",
		description:
			"캐시 갱신이 더 이상 효율적이지 않을 때 긴 도구 호출을 처리하는 방식입니다. 캐시가 만료되기 전에 기록을 압축하거나 만료되도록 둡니다.",
	},
	"providers.fetch": {
		label: "Fetch 제공자",
		description: "fetch/read URL 도구에 사용할 리더 백엔드 우선순위입니다.",
	},
	"providers.fireworksTier": {
		label: "Fireworks 등급",
		description:
			'Fireworks 및 Fireworks Nexus 요청의 서빙 경로입니다. Priority는 피크 트래픽 시 더 높은 안정성을 위해 `service_tier: "priority"`를 전송하며(높은 단가), Standard는 생략합니다. Fast(`-fast`), Ultrafast, Flex 및 Priority 레인이 없는 라우터 모델은 이 설정을 무시합니다.',
	},
	"providers.imageOrder": {
		label: "이미지 생성 제공자 순서",
		description:
			"이미지 생성에 우선 사용할 제공자 순서입니다. 목록에 없는 제공자는 현재 세션 제공자와 기본 순서에 따릅니다.",
	},
	"providers.kimiApiFormat": {
		label: "Kimi API 형식",
		description: "Kimi Code 제공자의 API 형식입니다(auto는 실시간 모델 메타데이터를 따릅니다).",
	},
	"providers.maxInFlightRequests": {
		label: "최대 동시 요청 수",
		description:
			'제공자 ID별(예: "openai" 또는 "anthropic") 최대 동시 LLM 요청 수로, 동일한 설정 루트를 사용하는 로컬 OMP 프로세스 간에 공유됩니다. 지정하지 않은 제공자는 제한이 없습니다.',
	},
	"providers.memoryModel": {
		label: "메모리 모델",
		description:
			"Mnemopi가 사실 추출 및 통합에 사용하는 LLM입니다. 기본 온라인 모델(/models의 TINY 역할, 없으면 smol/원격) 또는 로컬 온디바이스 모델을 선택할 수 있습니다.",
	},
	"providers.muse-code.storeResponses": {
		label: "Muse Code 응답 저장",
		description:
			"연결이 끊긴 턴을 다시 실행하는 대신 복구할 수 있도록 Muse Code 결과를 Meta 서버에 저장합니다. 저장된 실행의 프롬프트와 출력은 Meta 측에 보관됩니다.",
	},
	"providers.ollama-cloud.maxConcurrency": {
		label: "Ollama Cloud 최대 동시 실행 수",
		description:
			"프로세스당 동시 실행할 수 있는 Ollama Cloud 서브에이전트 최대 수입니다. 0으로 설정하면 제공자별 제한을 비활성화합니다.",
	},
	"providers.openai-codex.codeMode": {
		label: "Codex 코드 모드",
		description:
			"eval을 통해 코드 모드 모델을 사용하며, 다른 세션 도구는 eval에서 호출합니다. 자동 모드는 모델 카탈로그의 기능 표시를 따릅니다.",
	},
	"providers.openai-codex.codeModeDirectTools": {
		label: "코드 모드 추가 직접 도구",
		description: "eval, ask, todo, yield, think, checkpoint, rewind 외에 직접 호출을 허용할 도구 목록입니다.",
	},
	"providers.openai-codex.daybreak": {
		label: "Codex Daybreak Blue",
		description:
			"자격이 있는 ChatGPT 계정에서 Daybreak Blue 사이버 액세스 프로그램을 자동으로 요청합니다. OpenAI는 모델 개선을 위해 Daybreak Blue 세션의 콘텐츠를 사용할 수 있습니다. 전용 Daybreak Blue 모델(gpt-daybreak-blue-*)에는 적용되지 않으며, 해당 모델은 여전히 Daybreak 세션으로 실행될 수 있습니다.",
	},
	"providers.openaiExternalWebAccess": {
		label: "OpenAI 실시간 웹 검색",
		description:
			"OpenAI API 웹 검색이 실시간 웹 페이지를 가져오도록 허용합니다. 끄면 OpenAI의 캐시된 인덱스만 검색하며, 의료 모델은 임상 인덱스만 검색합니다.",
	},
	"providers.openaiLiveSteering": {
		label: "OpenAI 실시간 스티어링",
		description:
			"GPT-6 응답이 스트리밍되는 동안 입력한 메시지를 다음 도구 경계까지 기다리지 않고 Codex WebSocket을 통해 진행 중인 응답에 즉시 전달합니다.",
	},
	"providers.openaiResponsesWebsockets": {
		label: "OpenAI Responses WebSockets",
		description:
			"카탈로그에서 지원하는 표준 Responses 모델에 WebSockets를 선택 활성화합니다. 모델 또는 요청에서 false로 설정하면 비활성화됩니다.",
	},
	"providers.openaiWebsockets": {
		label: "OpenAI Codex WebSockets",
		description: "OpenAI Codex 모델 전용 WebSocket 정책입니다.",
	},
	"providers.openrouterVariant": {
		label: "OpenRouter 라우팅",
		description:
			"OpenRouter 모델 ID 뒤에 기본으로 추가할 라우팅 변형 접미사입니다(선택기에 이미 변형이 지정된 경우 재정의됩니다).",
	},
	"providers.streamFirstEventTimeoutSeconds": {
		label: "스트림 첫 이벤트 시간 초과",
		description:
			"모델 스트림의 첫 이벤트를 기다리는 시간(초)입니다. -1은 제공자/환경 변수 기본값을 사용하고, 0은 감시 타이머를 비활성화합니다.",
	},
	"providers.streamIdleTimeoutSeconds": {
		label: "스트림 유휴 시간 초과",
		description:
			"모델 스트림이 이벤트 사이에 응답 없이 유지될 수 있는 최대 시간(초)입니다. -1은 제공자/환경 변수 기본값을 사용하고, 0은 감시 타이머를 비활성화합니다.",
	},
	"providers.tinyModel": {
		label: "소형 모델",
		description:
			"세션 제목 생성에 사용할 모델입니다. 기본 온라인 모델(/models의 TINY 역할, 없으면 @smol) 또는 로컬 온디바이스 모델을 선택할 수 있습니다.",
	},
	"providers.tinyModelDevice": {
		label: "소형 모델 장치",
		description:
			"로컬 소형 모델(제목 및 메모리용)의 추론 백엔드입니다. ONNX 실행 제공자를 지정하거나, Apple silicon에서 MLX 가중치를 다운로드해 mlx-lm으로 실행하려면 `mlx`를 지정합니다. 기본값은 CPU 전용 ONNX이며 PI_TINY_DEVICE 환경 변수로 재정의할 수 있습니다.",
	},
	"providers.tinyModelDtype": {
		label: "소형 모델 정밀도",
		description:
			"로컬 소형 모델의 ONNX 양자화/정밀도입니다. 기본값은 각 모델의 기본 dtype(q4)을 사용하며, 정밀도가 낮을수록 빠르고 높을수록 정확합니다. MLX 백엔드에서는 사전 4비트 양자화 저장소를 사용하므로 무시됩니다. PI_TINY_DTYPE 환경 변수로 재정의할 수 있습니다.",
	},
	"providers.tts": {
		label: "TTS 제공자",
		description:
			"tts 도구에 사용할 백엔드입니다. 로컬 온디바이스 신경망 TTS(Kokoro-82M) 또는 xAI Grok Voice 중에서 선택합니다.",
	},
	"providers.unexpectedStopModel": {
		label: "예기치 않은 중단 감지 모델",
		description:
			"예기치 않은 중단을 감지하는 분류기입니다. 기본 온라인 모델(/models의 TINY 역할, 없으면 smol) 또는 로컬 온디바이스 모델을 선택할 수 있습니다.",
	},
	"providers.webKeyless": {
		label: "키리스 웹 서비스",
		description:
			"자격 증명 없이 타사 서비스로 웹 검색 및 URL 읽기를 사용할 수 있게 합니다(키리스 Parallel, Exa, Firecrawl, Keenable, Perplexity, Jina 리더 및 스크래핑 엔진인 Startpage, DuckDuckGo, Ecosia, Google, Mojeek, Hacker News). 끄면 직접 설정한 서비스만 실행됩니다.",
	},
	"providers.webSearchExclude": {
		label: "제외할 웹 검색 제공자",
		description: "대체 수단으로도 web_search에서 절대 사용하지 않을 제공자 목록입니다.",
	},
	"providers.webSearchGeminiModel": {
		label: "Gemini web_search 모델",
		description: "Gemini Google 검색 그라운딩에 사용할 모델 ID입니다(기본값 gemini-2.5-flash).",
	},
	"providers.webSearchOrder": {
		label: "웹 검색 제공자 순서",
		description: "web_search 도구의 우선 제공자 순서입니다. 목록에 없는 제공자는 기본 순서에 따릅니다.",
	},
	"providers.webSearchTimeoutSeconds": {
		label: "웹 검색 시간 초과",
		description:
			"web_search가 다음 대체 제공자로 넘어가기 전 각 제공자의 검색 전송에 적용할 최대 대기 시간(초, 최대 300)입니다.",
	},
	"pty.notify": {
		label: "콘솔 알림",
		description: "대화형 콘솔(bash `pty`)이 사용자 입력을 기다릴 때 알림을 표시합니다",
	},
	"python.interpreter": {
		label: "Python 인터프리터",
		description:
			"사용할 Python 실행 파일의 정확한 경로입니다(선택 사항). 설정하면 자동 Python 런타임 탐색을 건너뜁니다.",
	},
	"python.kernelMode": {
		label: "Python 커널 모드",
		description: "eval 호출 간에 IPython 커널을 유지할지, 매번 새로 시작할지 설정합니다.",
	},
	"ratchet.enabled": {
		label: "Ratchet",
		description: "ratchet eval/힐클라임 프렐루드를 활성화합니다. /ratchet 명령으로 현재 세션에서 켤 수 있습니다.",
	},
	"read.defaultLimit": {
		label: "기본 읽기 줄 수 한도",
		description: "에이전트가 제한 없이 read를 호출할 때 기본으로 반환하는 줄 수입니다.",
	},
	"read.renderMarkdown": {
		label: "Markdown 미리보기",
		description: "Markdown 읽기 결과를 원본 소스 대신 서식이 적용된 터미널 Markdown 미리보기로 렌더링합니다.",
	},
	"read.summarize.enabled": {
		label: "읽기 요약",
		description: "명시적 선택기 없이 read를 호출할 때 구조화된 코드 요약을 반환합니다.",
	},
	"read.summarize.minBodyLines": {
		label: "읽기 요약 본문 최소 줄 수",
		description: "읽기 요약에서 여러 줄 본문이나 리터럴을 접기 위한 최소 줄 수입니다.",
	},
	"read.summarize.minCommentLines": {
		label: "읽기 요약 주석 최소 줄 수",
		description: "읽기 요약에서 여러 줄 블록 주석을 접기 위한 최소 줄 수입니다.",
	},
	"read.summarize.minTotalLines": {
		label: "읽기 요약 최소 파일 길이",
		description: "전체 줄 수가 이 값보다 적은 파일은 구조화 요약 대신 원문 그대로 읽습니다.",
	},
	"read.summarize.prose": {
		label: "문서 텍스트 요약",
		description: "Markdown 및 일반 텍스트 읽기에도 구조화된 요약을 반환합니다.",
	},
	"read.summarize.unfoldLimit": {
		label: "읽기 요약 펼치기 상한",
		description:
			"BFS 펼치기 시 요약 크기의 최대 상한입니다. 펼쳤을 때 표시 줄 수가 이 값을 초과하는 구간은 접힌 상태로 건너뛰고 나머지 구간을 계속 펼칩니다.",
	},
	"read.summarize.unfoldUntil": {
		label: "읽기 요약 펼치기 목표",
		description:
			"요약이 최소 이 표시 줄 수에 도달할 때까지 생략 가능한 구간을 BFS 방식으로 펼칩니다. 0은 최외곽 생략만 유지합니다.",
	},
	"read.toolResultPreview": {
		label: "인라인 읽기 미리보기",
		description: "read 도구 결과를 요약 행 대신 대화 기록에 인라인으로 렌더링합니다.",
	},
	readLineNumbers: { label: "줄 번호", description: "기본적으로 read 도구 출력 앞에 줄 번호를 붙입니다." },
	"recap.enabled": {
		label: "유휴 요약",
		description: "터미널이 일정 시간 유휴 상태가 된 후 현재 진행 상황에 대한 간단한 LLM 요약을 생성합니다.",
	},
	"recap.idleSeconds": {
		label: "유휴 요약 대기 시간",
		description: "유휴 상태에서 요약을 표시하기 전까지 대기할 시간(초)입니다.",
	},
	repetitionPenalty: {
		label: "반복 페널티",
		description: "반복되는 토큰에 적용하는 페널티입니다(-1 = 제공자 기본값).",
	},
	"retry.baseDelayMs": {
		label: "재시도 기본 지연 시간",
		description: "재시도 간 지수 백오프의 기본 대기 시간(ms, 기본값 500)입니다.",
	},
	"retry.enabled": { label: "재시도 활성화", description: "API 요청 실패 시 자동 재시도를 사용할지 설정합니다." },
	"retry.fallbackChains": {
		label: "재시도 대체 체인",
		description:
			'모델 역할, 모델 선택기("provider/model-id") 또는 제공자 와일드카드("provider/*")를 순서가 지정된 대체 선택기 목록에 매핑하는 JSON 객체입니다(예: {"default":["openai/gpt-4o-mini"],"google-antigravity/*":["google/*","google-vertex/*"]}). 모델 기준 키는 역할과 관계없이 해당 모델이나 제공자가 활성화된 경우 항상 적용되며, "provider/*" 항목은 실패한 모델의 ID를 유지한 채 제공자만 교체합니다. ID 접두사가 포함된 와일드카드("openrouter/google/*")는 실패한 모델의 기본 ID에 새 접두사를 붙이며(google-antigravity/gemini-x -> openrouter/google/gemini-x), 키로 사용할 경우 해당 제공자의 지정된 접두사 하위 ID에만 일치합니다. 대체 항목에는 명시적 사고 접미사("provider/model:low", ":high", ":max", ":off")를 붙일 수 있으며, 접미사가 없으면 실패한 턴의 사고 강도를 상속하고 "provider/*" 항목은 항상 상속합니다.',
	},
	"retry.fallbackOn": {
		label: "대체 전환 조건",
		description: "설정된 대체 모델로 전환할 수 있는 실패 요청의 유형을 선택합니다.",
	},
	"retry.fallbackRevertPolicy": {
		label: "대체 복귀 정책",
		description: "대체 모델로 전환한 후 기본 모델로 복귀할 시점을 설정합니다.",
	},
	"retry.maxDelayMs": {
		label: "최대 재시도 지연 시간",
		description:
			"재시도 사이의 최대 대기 시간(ms)입니다. 제공자가 이보다 긴 대기를 요구하고 자격 증명이나 모델 대체도 성공하지 못하면 대기하는 대신 즉시 실패 처리합니다(예: Anthropic의 3시간 속도 제한 창). 0으로 설정하면 상한을 해제하여 제공자가 안내한 할당량 초기화 시점에 맞춰 세션이 자동 재개되도록 합니다.",
	},
	"retry.maxRetries": { label: "재시도 횟수", description: "API 오류 발생 시 최대 재시도 횟수입니다." },
	"retry.modelFallback": {
		label: "재시도 모델 대체",
		description:
			"제공자 오류 후 재시도 복구 시 retry.fallbackChains에 지정된 모델로 전환할 수 있게 합니다. 컨텍스트 자동 승격 설정과는 독립적으로 동작합니다.",
	},
	"retry.rateLimitWalksChain": {
		label: "속도 제한 시 대체 체인 즉시 순회",
		description:
			"속도 제한이 발생했을 때 실패한 모델로 서명된 사고가 포함된 턴에서도 retry.fallbackChains 순회를 보류하지 않습니다. 끄면(기본값) 대체 체인으로 넘어가기 전에 retry.maxRetries를 모두 소진할 때까지 속도 제한된 모델을 계속 재시도합니다.",
	},
	"retry.usageAwareFallback": {
		label: "사용량 인식 대체",
		description:
			"신뢰할 수 있는 코딩 플랜 할당량 보고서를 활용해 엄격한 사용량 한도에 도달하기 전에 동일 제공자 계정을 우선 사용하고, 그다음 설정된 대체 모델로 전환합니다. 일반 API 키는 제외됩니다.",
	},
	"retry.usageReservePct": {
		label: "예비 할당량 기준",
		description:
			"남은 비율이 이 값 미만이면 코딩 플랜 모델이 한도에 근접한 것으로 간주합니다. 사용량을 알 수 없거나 매핑되지 않은 경우 기본 모델을 유지합니다.",
	},
	"retry.usageReservePolicy": {
		label: "예비 할당량 정책",
		description: "동일 제공자의 모든 코딩 플랜 계정이 예비 할당량 구간에 들어갔을 때의 처리 방식을 선택합니다.",
	},
	"retry.waitForUsageReset": {
		label: "사용량 초기화 대기",
		description:
			"제공자가 사용량 한도 도달과 초기화 시점(예: 5시간 또는 주간 한도)을 안내한 경우, retry.maxDelayMs에 따라 즉시 실패하지 않고 초기화까지 대기한 뒤 재시도합니다. 대기는 ⎋ 키로 중단할 수 있으며 서브에이전트도 함께 대기하므로 무인 실행 시에는 비활성화하세요.",
	},
	"ruby.interpreter": {
		label: "Ruby 인터프리터",
		description: "사용할 Ruby 실행 파일의 정확한 경로입니다(선택 사항). 설정하면 자동 Ruby 런타임 탐색을 건너뜁니다.",
	},
	"searxng.basicPassword": {
		label: "SearXNG Basic 비밀번호",
		description: "SearXNG 인스턴스의 HTTP Basic 인증 비밀번호입니다.",
	},
	"searxng.basicUsername": {
		label: "SearXNG Basic 사용자 이름",
		description: "SearXNG 인스턴스의 HTTP Basic 인증 사용자 이름입니다.",
	},
	"searxng.categories": {
		label: "SearXNG 카테고리",
		description: "검색을 제한할 카테고리 목록입니다(쉼표로 구분, 예: general,news).",
	},
	"searxng.endpoint": {
		label: "SearXNG 엔드포인트",
		description: "웹 검색에 사용할 자체 호스팅 SearXNG 인스턴스의 기본 URL입니다.",
	},
	"searxng.engines": { label: "SearXNG 엔진", description: "사용을 제한할 검색 엔진 목록입니다(쉼표로 구분)." },
	"searxng.language": { label: "SearXNG 언어", description: "검색 결과의 기본 언어 코드입니다." },
	"searxng.safesearch": { label: "SearXNG 세이프서치" },
	"searxng.token": {
		label: "SearXNG 액세스 토큰",
		description: "SearXNG 인스턴스의 토큰 인증에 사용할 액세스 토큰입니다.",
	},
	"secrets.enabled": {
		label: "비밀 정보 숨기기",
		description: "AI 제공자에게 전송하기 전에 설정된 비밀 값을 난독화하고 자격 증명 형태의 토큰을 마스킹합니다.",
	},
	"security.enabled": {
		label: "보안",
		description: "OMP 네이티브 보안 스캔 계획·실행 및 읽기 전용 security:// 리소스 네임스페이스를 활성화합니다.",
	},
	"session.worktreeScope": {
		label: "재개 워크트리 범위",
		description: "세션 재개 선택기의 현재 폴더에 같은 저장소의 다른 워크트리 세션을 포함할지 선택합니다.",
	},
	setupVersion: {
		label: "설정 마법사 버전",
		description: "최근 실행한 설정 마법사 버전을 기록하여 버전별로 새로 추가된 안내 단계만 표시합니다.",
	},
	"share.redactSecrets": {
		label: "공유 시 비밀 정보 마스킹",
		description: "업로드 전에 /share 스냅샷에 비밀 정보 난독화기를 실행합니다(secrets.* 설정 사용).",
	},
	"share.serverUrl": {
		label: "공유 서버",
		description:
			"/share에서 사용하는 공유 뷰어/업로드 기본 주소입니다(암호화된 blob 업로드 및 뷰어, 링크 형식: <base>/<id>#<key>).",
	},
	"share.store": { label: "공유 저장소", description: "/share가 암호화된 세션 blob을 업로드하는 위치입니다." },
	"sharpshooter.injectionTokenLimit": {
		label: "Sharpshooter 주입 토큰 한도",
		description: "턴마다 컨텍스트에 주입할 프로젝트 결정 메모리의 최대 토큰 수입니다.",
	},
	"sharpshooter.intervalMinutes": {
		label: "Sharpshooter 통합 간격",
		description: "보류 중인 프로젝트 결정을 백그라운드에서 통합하는 간격(분)입니다.",
	},
	"sharpshooter.minPromptLength": {
		label: "Sharpshooter 최소 메시지 길이",
		description: "이 글자 수보다 짧은 사용자 메시지는 Sharpshooter 추출을 건너뜁니다(기본값 16).",
	},
	"sharpshooter.model": {
		label: "Sharpshooter 모델",
		description: "추출 및 통합에 사용할 모델 선택기입니다. 비워 두면 smol 역할을 사용합니다.",
	},
	"shellMinimizer.enabled": {
		label: "Shell 출력 축소",
		description: "장황한 Shell 출력(git, npm, cargo 등)을 에이전트에 반환하기 전에 압축합니다.",
	},
	"shellMinimizer.except": {
		label: "Shell 출력 축소 제외 목록",
		description: "출력 축소를 적용하지 않을 프로그램 이름 목록입니다.",
	},
	"shellMinimizer.legacyFilters": {
		label: "Shell 레거시 필터",
		description:
			"grep/find/pytest에 대해 기존 필터링 동작으로 되돌립니다. 미설정 시 OMP_MINIMIZER_LEGACY_FILTERS 환경 변수를 따릅니다.",
	},
	"shellMinimizer.maxCaptureBytes": {
		label: "Shell 출력 축소 캡처 한도",
		description: "명령당 캡처할 최대 바이트 수입니다. 초과하면 압축하지 않은 원본 출력으로 대체합니다(기본값 4 MiB).",
	},
	"shellMinimizer.only": {
		label: "Shell 출력 축소 허용 목록",
		description: "지정한 프로그램 이름(예: git)에만 출력 축소를 적용합니다. 비워 두면 모든 내장 필터를 활성화합니다.",
	},
	"shellMinimizer.settingsPath": {
		label: "Shell 출력 축소 설정 파일",
		description: "축소기 필드 기본값을 재정의할 선택적 TOML 설정 파일 경로입니다(~ 지원).",
	},
	"shellMinimizer.sourceOutlineLevel": {
		label: "Shell 출력 축소 소스 개요",
		description: "소스 파일의 cat/read에 적용할 소스 개요 모드입니다(default 또는 aggressive).",
	},
	shellPath: { label: "Shell 경로", description: "자동 감지 결과를 재정의할 사용자 지정 Shell 실행 파일 경로입니다." },
	showHardwareCursor: { label: "하드웨어 커서 표시", description: "IME 입력기 지원을 위해 터미널 커서를 표시합니다." },
	skillful: {
		label: "프롬프트에 스킬 목록 표시",
		description:
			"시스템 프롬프트에 사용 가능한 스킬을 나열합니다. 컨텍스트를 절약하려면 비활성화하고, /skillful로 세션별 전환이 가능합니다.",
	},
	"skills.customDirectories": {
		label: "사용자 지정 스킬 디렉터리",
		description: "스킬을 추가로 탐색할 사용자 지정 디렉터리 목록입니다.",
	},
	"skills.enableAgentsProject": {
		label: "Agents 프로젝트 스킬",
		description: ".agent/skills 및 .agents/skills에서 스킬을 불러옵니다.",
	},
	"skills.enableAgentsUser": {
		label: "Agents 사용자 스킬",
		description: "~/.agent/skills 및 ~/.agents/skills에서 스킬을 불러옵니다.",
	},
	"skills.enableClaudeProject": {
		label: "Claude 프로젝트 스킬",
		description: ".claude/skills에서 스킬을 불러옵니다.",
	},
	"skills.enableClaudeUser": { label: "Claude 사용자 스킬", description: "~/.claude/skills에서 스킬을 불러옵니다." },
	"skills.enableCodexUser": { label: "Codex 사용자 스킬", description: "~/.codex/skills에서 스킬을 불러옵니다." },
	"skills.enablePiProject": { label: "Pi 프로젝트 스킬", description: ".omp/skills에서 스킬을 불러옵니다." },
	"skills.enablePiUser": { label: "Pi 사용자 스킬", description: "~/.omp/agent/skills에서 스킬을 불러옵니다." },
	"skills.enableSkillCommands": { label: "스킬 명령", description: "스킬을 /skill:name 명령으로 등록합니다." },
	"skills.enabled": { label: "스킬 활성화", description: "스킬 탐색 및 로드 기능의 전체 켜기/끄기 설정입니다." },
	"skills.ignoredSkills": { label: "무시할 스킬", description: "이름 glob 패턴으로 무시할 스킬 목록입니다." },
	"skills.includeSkills": {
		label: "포함할 스킬",
		description: "비어 있지 않으면 이 glob 패턴과 이름이 일치하는 스킬만 불러옵니다.",
	},
	"skills.registryUrl": {
		label: "스킬 레지스트리",
		description:
			"`omp skill`에서 스킬 설치, 검색 및 게시에 사용하는 Skillshare 레지스트리 주소입니다(https://host[:port]).",
	},
	"snapcompact.shape": {
		label: "Snapcompact 프레임 형태",
		description:
			"snapcompact가 텍스트를 출력할 때 사용하는 프레임 형태입니다(압축 보관 및 인라인 이미지화). Auto는 현재 모델에 맞춰 조정된 형태를 선택합니다.",
	},
	"snapcompact.systemPrompt": {
		label: "Snapcompact 시스템 프롬프트",
		description:
			"실험 기능: 선택한 시스템 프롬프트 텍스트를 고밀도 PNG 이미지로 렌더링하여 첫 사용자 메시지에 첨부합니다(비전 모델 전용). 토큰을 절약하지만 이미지화된 텍스트에는 프롬프트 캐싱이 적용되지 않습니다.",
	},
	"snapcompact.toolResults": {
		label: "Snapcompact 도구 결과",
		description:
			"실험 기능: 최신 결과를 포함한 대용량 도구 결과를 텍스트 대신 고밀도 PNG 이미지로 렌더링합니다(비전 모델 전용). 누적된 검색 및 명령 출력의 토큰을 절약하며, read 결과는 모델이 이미지에서 정확히 편집할 수 있다고 알려진 경우를 제외하고 텍스트로 유지됩니다.",
	},
	"speech.cloud": {
		label: "클라우드 음성 읽기",
		description:
			"modelRoles.speech와 대체 모델에 구성된 클라우드 음성 모델(openai-speech/xai-tts)을 통해 발화 구간을 해당 엔드포인트로 전송해 읽습니다. 끄면 로컬 Phonon으로 읽습니다.",
	},
	"speech.enabled": {
		label: "음성 읽기",
		description: "어시스턴트 출력이 스트리밍되는 동안 스피커를 통해 소리로 읽어 줍니다.",
	},
	"speech.enhanced": {
		label: "향상된 음성 다듬기",
		description:
			"음성 합성 전에 tiny/smol 모델로 어시스턴트 출력을 자연스러운 구어체로 다듬습니다(코드는 설명하고 링크와 Markdown은 제거). 실패 시 기계적 정리로 대체됩니다.",
	},
	"speech.mode": {
		label: "음성 읽기 모드",
		description:
			"읽을 대상을 선택합니다. all은 어시스턴트 메시지와 사고 과정, assistant는 메시지만, yield는 턴 종료 시 최종 메시지만 읽습니다.",
	},
	"speech.speed": {
		label: "음성 읽기 속도",
		description: "어시스턴트 출력을 읽는 속도입니다. 1이 기본 속도이며 0.8–1.3 범위로 제한됩니다.",
	},
	"speech.voice": { label: "음성 읽기 목소리", description: "어시스턴트 출력을 읽을 때 사용하는 Phonon 음성입니다." },
	"speechgen.enabled": {
		label: "음성 생성",
		description: "온디바이스(Phonon) 또는 xAI Grok Voice로 음성 파일을 합성하는 tts 도구를 활성화합니다.",
	},
	"spelling.autocomplete": {
		label: "단어 자동 완성",
		description:
			"단어 자동 완성 제안을 인라인 힌트로 표시합니다. ⇥ 키로 공백을 포함해 적용하고, → 키로 공백 없이 적용합니다.",
	},
	"spelling.autocorrect": {
		label: "자동 수정 (macOS)",
		description: "단어 입력을 마친 후 신뢰도 높은 macOS 맞춤법 교정을 자동으로 적용합니다.",
	},
	"spelling.typoDetection": {
		label: "오타 감지 (macOS)",
		description: "활성화된 macOS 사전을 사용해 프롬프트에서 철자가 틀린 단어를 표시합니다.",
	},
	"spotlight.experiment.enabled": {
		label: "Spotlight 실험",
		description:
			"Stencil Spotlight로 도구 출력을 다듬고 find 결과의 순위를 매기며 컨텍스트를 압축하고, 다듬어진 각 결과를 세션에 기록합니다.",
	},
	"spotlight.experiment.find": {
		label: "Spotlight find 순위 지정",
		description: "Spotlight 실험이 켜져 있을 때 find 후보 파일의 순위를 Spotlight로 매길지 여부입니다.",
	},
	"ssh.multiplexing": {
		label: "SSH 멀티플렉싱",
		description:
			"ssh:// 읽기, 쓰기 및 프로브 시 호스트당 하나의 OpenSSH ControlMaster 연결을 공유합니다. 비활성화하면 ControlMaster/ControlPath/ControlPersist 옵션을 전달하지 않아 ssh_config(또는 ssh 래퍼)가 수정 없이 적용되며 호출마다 별도 연결을 엽니다.",
	},
	"startup.changelogMode": {
		label: "시작 시 변경 로그",
		description: "업데이트 노트를 요약, 전체 세부 정보 또는 숨김 중 어떤 상태로 표시할지 선택합니다.",
	},
	"startup.checkUpdate": { label: "업데이트 확인", description: "시작 시 omp 업데이트를 확인합니다." },
	"startup.modelScopeNotice": {
		label: "시작 시 모델 범위 안내",
		description:
			"--models 또는 enabledModels로 모델 범위가 지정된 경우 시작 시 Ctrl+P로 순환할 모델 목록을 표시합니다. 조용한 시작이 켜져 있으면 숨겨집니다.",
	},
	"startup.quiet": { label: "조용한 시작", description: "환영 화면과 시작 상태 메시지를 건너뜁니다." },
	"startup.setupWizard": {
		label: "설정 마법사",
		description: "새로 추가된 초기 설정 단계를 설정 버전당 한 번씩 표시합니다.",
	},
	"startup.showSplash": {
		label: "시작 스플래시 표시",
		description:
			"설정을 다시 실행하지 않고 일반 대화형 시작 시 전체 애니메이션 설정 스플래시를 표시합니다. 조용한 시작이 켜져 있으면 계속 숨겨집니다.",
	},
	"statusLine.compactThinkingLevel": {
		label: "간결한 사고 수준 표시",
		description:
			"사고 수준을 별도의 ` · <level>` 접미사 대신 모델 이름의 단일 아이콘으로 표시합니다. Tern 입력창에서는 별도 칩 대신 모델 칩의 아이콘으로 표시되며 아이콘을 클릭해 순환 전환할 수 있습니다.",
	},
	"statusLine.contextLine": {
		label: "컨텍스트 반응형 구분선",
		description:
			"왼쪽과 오른쪽 세그먼트 사이의 선이 컨텍스트 사용량을 표시하는 방식을 설정합니다(박스형 입력창 전용).",
	},
	"statusLine.leftSegments": {
		label: "상태 표시줄 왼쪽 세그먼트",
		description: "상태 표시줄 왼쪽에 순서대로 표시할 세그먼트 ID 목록입니다.",
	},
	"statusLine.preset": { label: "상태 표시줄 프리셋", description: "미리 구성된 상태 표시줄 설정입니다." },
	"statusLine.rightSegments": {
		label: "상태 표시줄 오른쪽 세그먼트",
		description: "상태 표시줄 오른쪽에 순서대로 표시할 세그먼트 ID 목록입니다.",
	},
	"statusLine.segmentOptions": {
		label: "상태 표시줄 세그먼트 옵션",
		description: "세그먼트 ID별로 각 세그먼트의 렌더링 옵션을 재정의합니다(키는 세그먼트 ID).",
	},
	"statusLine.separator": { label: "상태 표시줄 구분 기호", description: "세그먼트 사이 구분 기호의 스타일입니다." },
	"statusLine.sessionAccent": {
		label: "세션 강조 색상",
		description: "세션 이름의 색상을 편집기 테두리와 상태 표시줄 간격에 사용합니다.",
	},
	"statusLine.showHookStatus": {
		label: "훅 상태 표시",
		description: "상태 표시줄 아래에 훅 상태 메시지를 표시합니다.",
	},
	"statusLine.transparent": {
		label: "투명 상태 표시줄",
		description:
			"상태 표시줄에 테마의 `statusLineBg` 대신 터미널 기본 배경을 사용합니다. Powerline 끝 장식은 주변 터미널과 자연스럽게 이어지기 위해 대비되는 채우기가 필요하므로 생략됩니다.",
	},
	steeringMode: {
		label: "스티어링 모드",
		description: "에이전트가 작업 중일 때 대기열에 쌓인 메시지를 처리하는 방식입니다.",
	},
	"stream.redactPatterns": {
		label: "추가 마스킹 패턴",
		description:
			"env/secrets.yml 값과 내장 자격 증명 패턴 외에 스트리밍되는 모든 행에서 추가로 마스킹할 정규 표현식입니다.",
	},
	"stream.serverUrl": {
		label: "스트림 서버",
		description:
			"`omp stream`에서 사용하는 라이브 스트림 서버 주소입니다(https://host[:port]). 시청자는 <base>/<Stencil 사용자 이름>에서 시청할 수 있습니다.",
	},
	"stt.enabled": { label: "음성 텍스트 변환", description: "마이크를 통한 음성 텍스트 변환 입력을 활성화합니다." },
	"stt.language": {
		label: "음성 인식 언어",
		description: "음성 텍스트 변환에 사용할 인식 언어 코드입니다(기본값 en).",
	},
	"stt.modelName": {
		label: "음성 인식 모델",
		description:
			"로컬 온디바이스 음성 인식 모델입니다. Parakeet TDT v3(sherpa-onnx)가 기본 모델이며, Whisper base/small/large-v3-turbo(transformers.js)는 용량에 따라 다국어 지원 범위를 선택할 수 있습니다. 처음 사용할 때 다운로드됩니다.",
	},
	"stt.submitTrigger": {
		label: "음성 받아쓰기 전송 조건",
		description:
			"음성 받아쓰기를 자동으로 전송할 조건을 선택합니다(안 함, 해제 시(2단어 이상), 완성된 문장으로 해제 시, 또는 'Submit'이라고 말했을 때).",
	},
	symbolPreset: {
		label: "기호 프리셋",
		description: "아이콘 및 기호에 사용할 글리프 세트입니다(Unicode, Nerd Font 또는 ASCII).",
	},
	"task.agentAccountPools": {
		label: "에이전트별 계정 풀",
		description:
			"에이전트 이름과 사용 가능한 OAuth 계정(제공자별 식별 키 목록)의 매핑으로, 해당 서브에이전트가 지정된 계정만 사용하도록 제한합니다.",
	},
	"task.agentAdvisor": {
		label: "에이전트별 어드바이저",
		description:
			'에이전트 이름별로 어드바이저 모델을 설정합니다(제거된 advisor.subagents 대체). 예: { task: "on" }은 task 서브에이전트에 기본 어드바이저를 활성화합니다.',
	},
	"task.agentCompactionThresholdOverrides": {
		label: "에이전트별 압축 임계값 재정의",
		description:
			"에이전트 이름과 압축 임계값의 매핑입니다. 일치하면 compaction.modelThresholds 및 전역 임계값을 재정의합니다.",
	},
	"task.agentIdleTtlMs": {
		label: "에이전트 유휴 TTL",
		description:
			"유휴 서브에이전트가 디스크로 파킹되기 전 메모리에 유지되는 시간(ms)입니다. 파킹된 에이전트는 메시지를 받거나 재개될 때 자동으로 복구됩니다. 0으로 설정하면 타이머가 꺼지지만 최대 유휴 에이전트 수는 계속 적용됩니다.",
	},
	"task.maxIdleAgents": {
		label: "최대 유휴 에이전트 수",
		description:
			"작업을 마친 서브에이전트를 메모리에 동시에 몇 개까지 유지할지 정합니다. 이를 초과하면 가장 오래 유휴 상태였던 서브에이전트부터 유휴 TTL이 지나기 전이라도 바로 디스크로 파킹되며, 메시지를 받거나 재개되면 자동으로 복구됩니다. 0이면 제한이 없습니다.",
	},
	"task.agentModelOverrides": {
		label: "서브에이전트별 모델 재정의",
		description:
			"서브에이전트 이름과 모델 선택기의 매핑으로, 각 에이전트의 기본 모델을 재정의합니다(/agents 패널에서 관리).",
	},
	"task.agentPrewalk": {
		label: "서브에이전트별 Prewalk 재정의",
		description: "서브에이전트 이름과 Prewalk 활성화 여부의 매핑입니다(/agents 패널에서 P 키로 전환).",
	},
	"task.agentServiceTierOverrides": {
		label: "서브에이전트별 서비스 등급 재정의",
		description: "에이전트 또는 작업별로 서비스 등급을 재정의하는 키-값 매핑입니다.",
	},
	"task.agentSoftRequestBudget": {
		label: "에이전트별 소프트 요청 예산",
		description:
			"에이전트 이름별로 task.softRequestBudget을 재정의하는 매핑입니다. 값을 0으로 설정하면 해당 에이전트의 예산 보호를 비활성화합니다.",
	},
	"task.autoParallel": {
		label: "자동 병렬 실행",
		description:
			"'judge' 역할로 해석된 네이티브 판정 모델에 각 새 최상위 프롬프트 중 동시에 실행할 수 있는 부분을 질의합니다. 네이티브 판정 모델과 task 도구가 모두 필요하며, 없으면 판단을 수행하지 않습니다.",
	},
	"task.batch": {
		label: "일괄 작업 호출",
		description:
			"task 도구를 일괄 호출 형식으로 전환합니다. 한 번의 호출에 { context, tasks[] }를 전달하여 항목당 하나의 서브에이전트를 실행하며, 항목별 에이전트(기본값은 세션 생성 정책 에이전트), 항목별 격리, 그리고 모든 할당 앞에 붙는 필수 공유 컨텍스트를 지정할 수 있습니다. 논블로킹 에이전트는 작업 ID를, 블로킹 에이전트는 결과를 바로 반환합니다. 비활성화하면 단일 생성 스키마로 되돌아갑니다.",
	},
	"task.completionProbe": {
		label: "서브에이전트 완료도 점검",
		description:
			"/btw와 유사한 캐시된 보조 요청을 통해 실행 중인 서브에이전트에 작업 완료도를 추정하도록 요청합니다(2분, 5분, 10분, 30분 후 및 이후 매시간). 추정치는 wait 및 task 보기의 서브에이전트 옆에 표시됩니다. 대화형 세션의 메인 에이전트가 생성한 서브에이전트에만 적용되며 print, RPC, ACP 및 SDK 실행에서는 점검하지 않습니다.",
	},
	"task.crossInstance": {
		label: "인스턴스 간 에이전트 메시징",
		description:
			"이 폴더의 다른 omp 인스턴스가 에이전트 출력을 읽고 에이전트를 깨울 수 있는 메시지를 보낼 수 있도록 허용합니다.",
	},
	"task.disabledAgents": {
		label: "비활성화된 서브에이전트",
		description: "task 도구에서 제공하지 않을 비활성화된 서브에이전트 이름 목록입니다(/agents 패널에서 관리).",
	},
	"task.eager": {
		label: "작업 위임 우선",
		description:
			"메인 에이전트가 작업을 위임하도록 얼마나 강하게 유도할지 설정합니다. 서브에이전트는 모델 자체 정책을 유지합니다.",
	},
	"task.enableEffort": {
		label: "작업별 사고 강도",
		description:
			"task 생성 시 선택적 effort 매개변수를 노출하여 호출자가 각 서브에이전트의 사고 수준을 재정의할 수 있게 합니다.",
	},
	"task.enableLsp": {
		label: "서브에이전트 LSP 편집 검사",
		description:
			"서브에이전트의 편집에 대해 LSP 서식 지정 및 진단을 실행합니다. 서브에이전트 비용을 낮추기 위해 기본값은 비활성화이며, 어느 경우든 lsp 도구 자체는 계속 사용할 수 있습니다.",
	},
	"task.isolation.apply": {
		label: "격리된 변경 사항 적용",
		description:
			"성공한 격리 작업의 변경 사항을 상위 체크아웃에 자동으로 적용합니다. 비활성화하면 패치 또는 브랜치 산출물을 그대로 유지합니다.",
	},
	"task.isolation.commits": {
		label: "격리 커밋 스타일",
		description: "중첩된 저장소 변경 사항의 커밋 메시지 스타일입니다(일반 또는 AI 생성).",
	},
	"task.isolation.enabled": {
		label: "격리된 서브에이전트 허용",
		description:
			"`isolated: true`를 사용한 작업별 격리를 허용합니다. 이를 지정하지 않은 작업은 공유 체크아웃에서 실행됩니다.",
	},
	"task.isolation.merge": {
		label: "격리 병합 전략",
		description: "격리된 작업의 변경 사항을 통합하는 방식입니다(패치 적용 또는 브랜치 병합).",
	},
	"task.maxConcurrency": {
		label: "최대 동시 작업 수",
		description: "동시에 실행할 수 있는 최대 서브에이전트 수입니다.",
	},
	"task.maxEffort": {
		label: "생성당 최대 사고 강도",
		description:
			"task 도구의 생성별 effort 힌트 또는 호출별 모델에 허용되는 최대 추론 강도입니다. 명시적 `:level`은 이 상한 이하에서 지원되는 가장 높은 강도로 제한되고, `:level`이 생략되면 에이전트의 사고 수준을 상속하되 이 값으로 상한이 적용됩니다(콜드 복구 시에도 상한 재적용). 미설정, `:inherit`, `:off`는 기존 의미를 유지합니다. 호출별 모델은 이 상한 이하의 강도를 지원해야 하며, 기본값은 모델의 전체 범위를 유지합니다.",
	},
	"task.maxRecursionDepth": {
		label: "최대 작업 재귀 깊이",
		description: "서브에이전트가 자체 서브에이전트를 중첩 생성할 수 있는 최대 깊이입니다.",
	},
	"task.maxRuntimeMs": {
		label: "최대 서브에이전트 실행 시간",
		description:
			"서브에이전트당 최대 실제 경과 시간 제한(ms)입니다. 0은 비활성화합니다. 추론 계층 감시 타이머를 벗어나는 제공자 측 스트림 멈춤에 대한 다층 방어 수단으로, 초과 시 'timed out' 사유와 함께 정상적으로 서브에이전트를 중단합니다.",
	},
	"task.peerMessaging": {
		label: "서브에이전트 간 메시지 전송",
		description:
			"서브에이전트가 동급 서브에이전트 및 주 에이전트에게 메시지를 보낼 수 있도록 허용합니다. 끄면 서브에이전트는 동급 목록을 받지 않고 최종 결과로만 보고합니다.",
	},
	"task.perCallModel": {
		label: "호출별 모델 지정",
		description:
			"서브에이전트 호출이 하나의 정확한 provider/model-id[@upstream][:level] 선택기로 모델을 지정할 수 있는지 설정합니다. @upstream 고정은 모델 식별의 일부이며 집계 제공자에서만 지원됩니다. 설정에서 이미 라우팅 가능한 모델만 허용됩니다. 프로젝트 설정에서는 끌 수만 있고 켤 수 없으며 모델을 승인할 수도 없습니다.",
	},
	"task.perCallModelAllow": {
		label: "호출별 모델 허용 목록",
		description:
			"정확한 선택기(`provider/model-id`) 목록입니다. `@upstream`은 고정된 OpenRouter/Vercel 경로에만 포함할 수 있습니다(예: `openrouter/x@y`). 설정하면 호출별 모델이 이 목록에도 포함되어야 합니다. 비어 있으면 설정에서 허용하는 모든 모델을 사용할 수 있으며, 프로젝트 목록은 이 목록의 범위를 더 좁힐 수만 있습니다.",
	},
	"task.prewalk": {
		label: "일반 작업 Prewalk",
		description:
			"기본 내장 `task` 서브에이전트에 Prewalk를 활성화합니다. 해석된 모델로 시작해 계획을 세우고 구현을 시작한 뒤, 첫 편집/쓰기 시점에 'smol' 역할로 인계합니다. 에이전트별 재정의(task.agentPrewalk, /agents 허브에서 설정)와 사용자 에이전트의 `prewalk` 프론트매터는 이 전환 설정과 무관하게 적용됩니다.",
	},
	"task.showResolvedModelBadge": {
		label: "선택된 모델 배지 표시",
		description: "작업 위젯 상태 표시줄에 각 서브에이전트가 실제로 사용하는 모델 ID를 표시합니다.",
	},
	"task.softRequestBudget": {
		label: "서브에이전트 소프트 요청 예산",
		description:
			"서브에이전트별 소프트 요청 예산(실행당 어시스턴트 요청 수)입니다. 초과 시 마무리 스티어링 안내가 주입되며(task.softRequestBudgetNotice 참조), 예산의 1.5배에 도달하면 실행이 강제 중단되고 에이전트가 부분 결과를 반환해야 합니다. 0은 보호 기능을 비활성화합니다. 내장 scout/sonic 에이전트에는 더 낮은 기본 예산 상한이 적용되므로, 그보다 낮은 값을 설정하면 해당 값이 적용됩니다. task.agentSoftRequestBudget 항목은 지정된 에이전트에 대해 이 예산을 대체합니다.",
	},
	"task.softRequestBudgetNotice": {
		label: "소프트 요청 예산 안내",
		description:
			"서브에이전트가 소프트 요청 예산을 초과할 때 1.5배 강제 중단 전에 작업을 마무리하도록 스티어링 안내를 한 번 주입합니다.",
	},
	"task.speculativeLaunch": {
		label: "예측적 작업 실행",
		description:
			"전체 task 호출이 끝나기를 기다리지 않고 각 tasks[] 항목의 스트리밍이 끝나는 즉시 일괄 서브에이전트를 시작합니다. 최종 호출이 검증에 실패하거나 차단되거나 인수가 변경되면 실행된 에이전트는 중단됩니다. task 자동 승인이 설정되어 있고 확장 기능 도구 수명 주기 핸들러가 없어야 동작합니다.",
	},
	"task.steps": {
		label: "순차 작업 단계",
		description:
			"생성된 작업이 단일 `task` 대신 순서가 있는 `steps`를 받습니다. 서브에이전트는 첫 단계를 수행한 뒤 이전 단계가 끝날 때마다 다음 단계를 받으며, 4단계를 초과하면 앞선 메시지에 두 단계 이상이 함께 전달됩니다. 마지막 단계의 결과가 작업의 최종 결과가 됩니다.",
	},
	"task.structured": {
		label: "구조화된 작업 결과",
		description:
			"task 도구에 outputSchema/schemaMode를 노출하고 에이전트 출력 스키마를 준수합니다. 스키마가 있는 서브에이전트는 yield 도구를 통해 결과를 반환하며 스키마에 따라 검증됩니다. 끄면 정의에 structured: true가 설정된 에이전트를 제외한 task 서브에이전트가 스키마를 무시합니다. 스키마가 없는 서브에이전트는 yield 도구 없이 최종 메시지를 반환합니다. eval agent()/workpool 생성은 항상 스키마를 준수합니다.",
	},
	"task.workerThreads": {
		label: "서브에이전트 워커 스레드",
		description:
			"서브에이전트용 최대 워커 스레드 수입니다. 최대 8개의 동시 서브에이전트는 메인 스레드에서 실행되며, 9개부터 워커 1개가 추가되고 수가 두 배가 될 때마다(18, 36, 72) 하나씩 더 추가됩니다. 워커는 실행 중인 서브에이전트가 없으면 1분 후 종료됩니다. 0으로 설정하면 모든 서브에이전트를 메인 스레드에서 실행합니다.",
	},
	"tasks.todoClearDelay": {
		label: "할 일 자동 정리 지연",
		description: "완료되거나 중단된 할 일이 할 일 위젯에서 제거되기까지의 지연 시간입니다.",
	},
	"telemetry.otlpExportEnabled": {
		label: "OTLP 원격 측정 내보내기",
		description:
			"OMP가 OTEL_* 엔드포인트를 사용해 트레이스, 로그 및 메트릭을 내보낼 수 있도록 허용합니다. 변경 사항은 다음 실행 시 적용됩니다.",
	},
	temperature: { label: "온도", description: "샘플링 온도입니다(0 = 결정적, 1 = 창의적, -1 = 제공자 기본값)." },
	"terminal.programStatus": {
		label: "프로그램 상태 (OSC 7501)",
		description:
			"터미널 탭 표시기와 에이전트 받은 편지함을 위해 OSC 7501을 통해 에이전트의 상태(작업 중, 사용자 대기 중, 완료, 실패)를 보고합니다.",
	},
	"terminal.showImages": { label: "인라인 이미지 표시", description: "터미널에 이미지를 인라인으로 렌더링합니다." },
	"terminal.showProgress": {
		label: "네이티브 터미널 진행률",
		description:
			"에이전트나 컨텍스트 유지 관리가 실행되는 동안 OSC 9;4 불확정 진행률 표시를 출력합니다(Tern에서는 항상 활성화됨).",
	},
	textVerbosity: {
		label: "텍스트 상세도",
		description: "OpenAI Responses 및 Codex 응답의 상세도입니다(low, medium 또는 high).",
	},
	"theme.dark": { label: "다크 테마", description: "터미널 배경이 어두울 때 사용하는 테마입니다." },
	"theme.light": { label: "라이트 테마", description: "터미널 배경이 밝을 때 사용하는 테마입니다." },
	"thinkingBudgets.high": {
		label: "사고 예산 (high)",
		description: "high 사고 수준의 추론 토큰 예산입니다(기본값 16384).",
	},
	"thinkingBudgets.low": {
		label: "사고 예산 (low)",
		description: "low 사고 수준의 추론 토큰 예산입니다(기본값 2048).",
	},
	"thinkingBudgets.max": {
		label: "사고 예산 (max)",
		description: "max 사고 수준의 추론 토큰 예산입니다(기본값 32768).",
	},
	"thinkingBudgets.medium": {
		label: "사고 예산 (medium)",
		description: "medium 사고 수준의 추론 토큰 예산입니다(기본값 8192).",
	},
	"thinkingBudgets.minimal": {
		label: "사고 예산 (minimal)",
		description: "minimal 사고 수준의 추론 토큰 예산입니다(기본값 1024).",
	},
	"thinkingBudgets.xhigh": {
		label: "사고 예산 (xhigh)",
		description: "xhigh 사고 수준의 추론 토큰 예산입니다(기본값 32768).",
	},
	thinkingProgressUpdates: {
		label: "사고 요약 대신 진행 상황 표시",
		description:
			"도구 호출 사이에 사고 요약 대신 모델이 출력하는 짧은 진행 상황 메모를 표시합니다(Claude Fable 5, Mythos 5.1+, Opus 5.5, Sonnet 5.5).",
	},
	"tier.advisor": {
		label: "서비스 등급 — 어드바이저",
		description:
			"어드바이저 모델의 서비스 등급입니다. None은 표준 처리, Inherit은 메인 에이전트의 현재 모델 계열별 등급을 따르며, 특정 값을 선택하면 어드바이저 모델의 계열에 적용됩니다.",
	},
	"tier.anthropic": {
		label: "서비스 등급 — Anthropic",
		description:
			'Claude 요청의 처리 등급입니다. `priority`는 지원되는 Anthropic 직접 연결 모델에서 빠른 모드(`speed: "fast"`)를 활성화하며, Bedrock/Vertex Claude 및 OpenRouter 경유 시에는 무시됩니다.',
	},
	"tier.devin": {
		label: "서비스 등급 — Devin",
		description:
			"Devin 요청의 처리 등급입니다. `priority`는 지원되는 모델의 고속 경로(`-fast`, `-priority`, `-lightning` 와이어 ID)로 전송하며, Devin 모델에서 `/fast`와 동일한 전환입니다.",
	},
	"tier.google": {
		label: "서비스 등급 — Google",
		description:
			"Gemini(Google AI Studio + Vertex) 요청 및 OpenRouter를 통해 라우팅되는 Google 계열 모델의 처리 등급입니다(none = 생략). 최상위 `serviceTier` 필드로 전송됩니다.",
	},
	"tier.openai": {
		label: "서비스 등급 — OpenAI",
		description:
			"OpenAI / OpenAI-Codex 요청 및 OpenRouter를 통해 라우팅되는 OpenAI 계열 모델의 처리 등급입니다(none = 생략). `service_tier` 필드로 전송됩니다.",
	},
	"tier.subagent": {
		label: "서비스 등급 — 서브에이전트",
		description:
			"생성된 task/eval 서브에이전트의 서비스 등급입니다. Inherit은 메인 에이전트의 현재 모델 계열별 등급을 따르며(/fast 추적), 특정 값을 선택하면 서브에이전트 모델이 속한 계열에 적용됩니다.",
	},
	"title.generator": {
		label: "제목 생성기",
		description: "사용자 메시지를 기반으로 제목 없는 세션의 이름을 생성하는 방식입니다.",
	},
	"title.icons": {
		label: "제목 아이콘",
		description: "새로 생성되거나 /rename으로 변경한 세션 제목 앞에 붙는 아이콘과 짧은 코드입니다.",
	},
	"title.refreshAfterPrompts": {
		label: "프롬프트 횟수별 제목 새로고침",
		description:
			"시간이 아니라 보낸 프롬프트 횟수를 기준으로 합니다. 이 횟수마다 자동 생성된 세션 제목이 대화 내용에 여전히 맞는지 판정 모델에 확인하고, 맞지 않으면 다시 생성합니다. 0은 비활성화합니다.",
	},
	"title.refreshOnReplan": {
		label: "재계획 시 제목 새로고침",
		description: "사용자가 직접 설정한 제목이 아닌 경우, todo init 재계획 후 자동 생성된 세션 제목을 새로고침합니다.",
	},
	"todo.backend": {
		label: "할 일 백엔드",
		description: "할 일 목록을 미러링할 확장 기능입니다. 네이티브를 선택하면 세션 내부에만 유지됩니다.",
	},
	"todo.eager": {
		label: "할 일 자동 생성",
		description: "첫 메시지 이후 할 일 목록 자동 생성을 얼마나 강하게 유도할지 설정합니다.",
	},
	"todo.enabled": { label: "할 일", description: "작업 추적을 위한 todo 도구를 활성화합니다." },
	"todo.midRunNudges": {
		label: "실행 중 할 일 업데이트 알림",
		description: "긴 턴에서 변경 작업이 계속될 때 할 일 목록을 업데이트하도록 알림을 보내는 빈도입니다.",
	},
	"todo.reminders": {
		label: "할 일 완료 알림",
		description: "에이전트가 종료되기 전에 남은 할 일을 완료하도록 알림을 보냅니다.",
	},
	"todo.remindersMax": {
		label: "할 일 알림 한도",
		description: "중단하기 전까지 보낼 최대 할 일 완료 알림 횟수입니다.",
	},
	"toolInterceptor.enabled": {
		label: "도구 인터셉터",
		description: "승인을 요청하기 전에 인터셉터 패턴이나 판별 모델 질문과 일치하는 도구 호출을 차단합니다.",
	},
	"tools.abortOnFabricatedResult": {
		label: "조작된 도구 결과 시 즉시 중단",
		description:
			"인밴드 도구 호출 사용 중 모델이 턴 도중 도구 결과를 지어내기 시작하면 즉시 중단합니다. 비활성화하면 모델이 생성을 마친 뒤 조작된 후속 내용만 폐기합니다.",
	},
	"tools.approval": {
		label: "도구 승인 정책",
		description:
			"도구별 승인 정책입니다. 'allow'는 자동 승인, 'prompt'는 확인 요청, 'deny'는 차단으로 설정합니다. 이 재정의 규칙은 모든 승인 모드에서 적용됩니다.",
	},
	"tools.approvalKeys": {
		label: "승인 단축키 정책",
		description:
			"승인 프롬프트에 응답할 키 동작입니다. 엄격 모드에서는 Enter를 무시하고 방향키를 입력창에 남겨 실수로 Enter를 눌러 승인·거부하거나 미완성 초안을 보내는 것을 방지합니다. 클릭 또는 Ctrl+Enter로 승인하고 Esc로 거부합니다.",
	},
	"tools.approvalMode": {
		label: "도구 승인",
		description:
			"도구 호출의 기본 승인 동작입니다. '항상 묻기'는 읽기 전용 도구만 자동 승인합니다. '묻고 기억하기'는 파일 읽기 전에도 확인을 요청하며 파일이나 폴더 단위로 허용을 기억할 수 있습니다. '쓰기'는 읽기 및 워크스페이스 쓰기 도구를 자동 승인합니다. 'Yolo'는 모든 단계를 자동 승인하지만 사용자 정책에 따라 확인을 요청하거나 차단할 수 있습니다.",
	},
	"tools.artifactHeadBytes": {
		label: "아티팩트 앞부분 크기 (KB)",
		description:
			"출력이 아티팩트로 분리될 때 뒷부분과 함께 인라인으로 유지할 앞부분 크기입니다(중간 생략). 0으로 설정하면 비활성화하고 뒷부분만 유지합니다.",
	},
	"tools.artifactMaxBytes": {
		label: "아티팩트 파일 크기 상한 (MB)",
		description:
			"스트리밍 도구 출력(bash, python, js eval)을 저장하는 아티팩트 파일의 최대 크기입니다. 이를 초과하면 시작 부분(최대 3 MB)과 가장 최근의 나머지 부분을 유지하고 사이에 잘림 안내를 삽입합니다. 0 = 무제한.",
	},
	"tools.artifactSpillThreshold": {
		label: "아티팩트 분리 임계값 (KB)",
		description: "이 크기를 초과하는 도구 출력은 아티팩트로 저장되며 뒷부분만 인라인으로 유지됩니다.",
	},
	"tools.artifactTailBytes": {
		label: "아티팩트 뒷부분 크기 (KB)",
		description: "출력이 아티팩트로 분리될 때 인라인으로 유지할 뒷부분 크기입니다.",
	},
	"tools.artifactTailLines": {
		label: "아티팩트 뒷부분 줄 수",
		description: "출력이 아티팩트로 분리될 때 인라인으로 유지할 최대 뒷부분 줄 수입니다.",
	},
	"tools.commandDocs": {
		label: "도구 명령 프롬프트 문서",
		description:
			"마운트된 명령 중 시스템 프롬프트에 `--help` 텍스트를 인라인으로 포함할 대상을 선택합니다. 기본 제공 전용을 선택하면 핵심 도구는 인라인으로 유지되고 MCP 및 확장 기능 도구는 필요할 때 조회합니다.",
	},
	"tools.commandInline": {
		label: "도구 명령 인라인 도움말",
		description:
			"도구 명령 프롬프트 문서가 '기본 제공 전용'일 때, 이름이 이 glob 패턴과 일치하는 동적 명령도 인라인으로 포함합니다(예: mcp__context_mode_*). '카탈로그 전용'에서는 이 설정을 무시합니다.",
	},
	"tools.commandNotices": {
		label: "도구 명령 마운트 알림",
		description:
			"MCP 또는 확장 기능 도구가 명령으로 마운트되거나 마운트 해제될 때 알림을 표시합니다. 모델은 다음 프롬프트에서 변경 사항을 자동으로 인식합니다.",
	},
	"tools.commands": {
		label: "도구 명령",
		description:
			"자주 쓰이지 않는(검색 가능한) 도구의 스키마를 매 요청마다 전송하는 대신, 스키마 기반 `--help`가 포함된 bash 명령으로 마운트합니다. bash 도구가 필요하며, bash 도구가 없는 세션에서는 활성화된 모든 도구가 최상위에 유지됩니다. 비활성화하면 활성화된 모든 도구를 최상위에 노출합니다.",
	},
	"tools.format": {
		label: "도구 호출 모드",
		description:
			"도구를 모델에 노출하는 방식을 제어합니다. Auto는 선택한 모델이 미지원으로 표시된 경우가 아니면 제공자 네이티브 도구 호출을 사용하고, 미지원 시 GLM 자체 방언으로 대체합니다. Native는 제공자 네이티브 도구를 강제하며, 다른 값은 지정된 자체 방언을 강제합니다.",
	},
	"tools.intentTracing": {
		label: "의도 추적",
		description:
			"에이전트가 각 도구를 실행하기 전에 호출 의도를 설명하도록 요청합니다. 미설정 시 대화형 TUI에서는 활성화되고, print·RPC·ACP·SDK 세션에서는 비활성화됩니다.",
	},
	"tools.maxTimeout": {
		label: "최대 도구 시간 초과",
		description: "에이전트가 모든 도구에 설정할 수 있는 최대 시간 초과(초)입니다(0 = 제한 없음).",
	},
	"tools.outputMaxColumns": {
		label: "출력 열 상한",
		description:
			"스트리밍 도구 출력(bash, python, js eval) 및 `read`의 줄당 바이트 상한입니다. 이 너비를 초과하는 줄은 말줄임표로 잘리며 다음 줄바꿈까지의 나머지 바이트는 버려집니다. 0은 비활성화합니다.",
	},
	"tools.restrictedFolders": {
		label: "제한된 폴더",
		description:
			'승인 모드나 기억된 허용 여부와 관계없이 모든 읽기, 쓰기, 편집, 검색 또는 명령 실행에 명시적 승인이 필요한 폴더 목록입니다. 해당 폴더와 모든 하위 항목이 제한되며, 명령은 실행되는 디렉터리를 기준으로 일치합니다. 경로의 JSON 목록으로 지정합니다(예: ["~/secrets"]).',
	},
	"tools.speculativeExecution.enabled": {
		label: "실험적 예측 실행",
		description:
			"폐기 안전한 1단계 기능을 활성화합니다. 직접 read 호출과 중첩 eval을 통한 검증된 로컬 읽기만 대상이며, 네트워크 요청, 제공자 응답 생성 및 실제 파일 시스템 쓰기는 이 기준선에 포함되지 않습니다.",
	},
	"tools.speculativeExecution.maxInFlight": {
		label: "예측 실행 동시 처리 수",
		description: "일반 디스패치 전에 미리 실행할 수 있는 검증된 로컬 읽기의 최대 개수입니다.",
	},
	"tools.xdev": {
		label: "xd:// 도구",
		description:
			"자주 쓰이지 않는(탐색 가능한) 도구의 스키마를 매 요청마다 보내는 대신 xd:// 장치 URL 아래에 마운트하여 read/write로 제어합니다. 명시적 도구 목록에서 read는 허용하지만 write를 제외한 세션은 장치 전용 쓰기 전송을 통해 장치를 마운트합니다(장치 외에는 local:// 임시 영역만 쓰기 가능). 비활성화하면 활성화된 모든 도구를 최상위에 노출합니다.",
	},
	"tools.xdevDocs": {
		label: "xd:// 프롬프트 문서",
		description:
			"시스템 프롬프트에 인라인으로 포함할 마운트 장치 문서와 스키마 범위를 선택합니다. Built-ins는 핵심 도구만 인라인으로 유지하고 MCP 및 확장 기능 도구는 필요 시 로드합니다.",
	},
	"tools.xdevInlineDevices": {
		label: "xd:// 인라인 장치",
		description:
			"xd:// 프롬프트 문서가 내장 도구 전용으로 설정된 경우, 이름이 이 glob 패턴과 일치하는 동적 장치를 인라인으로 포함합니다(예: mcp__context_mode_*). 카탈로그 전용 모드에서는 이 설정을 무시합니다.",
	},
	topK: { label: "Top K", description: "상위 K개의 토큰 중에서 샘플링합니다(-1 = 제공자 기본값)." },
	topP: { label: "Top P", description: "뉴클리어스 샘플링 임계값입니다(0-1, -1 = 제공자 기본값)." },
	treeFilterMode: { label: "세션 트리 필터", description: "세션 트리를 열 때 적용할 기본 필터 모드입니다." },
	"tts.localModel": {
		label: "로컬 TTS 모델",
		description: "로컬 TTS 백엔드에서 사용하는 온디바이스 신경망 TTS 모델입니다(Kokoro-82M).",
	},
	"tts.localSpeed": {
		label: "로컬 TTS 속도",
		description: "로컬 TTS 백엔드(tts 도구, omp say)의 발화 속도입니다. 1이 기본 속도이며 0.8–1.3 범위로 제한됩니다.",
	},
	"tts.localVoice": {
		label: "로컬 TTS 음성",
		description: "로컬 TTS 백엔드에서 사용하는 Phonon 음성입니다(미국식/영국식, 여성/남성).",
	},
	"ttsr.builtinRules": {
		label: "내장 규칙",
		description: "에이전트에 기본 포함된 규칙을 불러옵니다(ttsr.disabledRules로 개별 재정의 가능).",
	},
	"ttsr.contextMode": {
		label: "TTSR 컨텍스트 모드",
		description: "TTSR이 트리거될 때 부분 출력을 어떻게 처리할지 설정합니다.",
	},
	"ttsr.disabledRules": {
		label: "비활성화된 규칙",
		description: "완전히 무시할 규칙 이름 목록입니다(내장 기본 규칙과 사용자 규칙 모두에 적용).",
	},
	"ttsr.enabled": {
		label: "TTSR",
		description: "출력이 규칙 패턴과 일치하면 스트리밍 도중 에이전트를 중단합니다(Time-Traveling Stream Rules).",
	},
	"ttsr.interruptMode": {
		label: "TTSR 중단 모드",
		description: "스트리밍 도중 즉시 중단할지, 완료 후 경고를 주입할지 선택합니다.",
	},
	"ttsr.judge": {
		label: "판정 규칙",
		description:
			"완료된 응답, 추론 및 도구 호출에 대해 각 `question` 규칙을 judge 모델 역할에 평가 요청하며, '예'로 판정되면 해당 규칙을 경고로 주입합니다.",
	},
	"ttsr.repeatGap": { label: "TTSR 반복 간격", description: "규칙이 다시 트리거되기 전까지 필요한 메시지 수입니다." },
	"ttsr.repeatMode": {
		label: "TTSR 반복 모드",
		description: "규칙의 반복 트리거 방식을 설정합니다(세션당 한 번 또는 일정 메시지 간격 후).",
	},
	"tui.autoGraph": {
		label: "표 자동 그래프화",
		description:
			"그래픽 표시를 지원하는 터미널에서 에이전트 답변의 숫자 표 아래에 현재 테마 색상으로 차트를 그립니다.",
	},
	"tui.codeFrame": {
		label: "코드 블록 테두리",
		description:
			"들여쓰기된 블록을 포함해 코드 블록을 ``` 줄 대신 언어가 표시된 위쪽 점선과 빈 아래쪽 점선 사이에 표시합니다. 코드 줄을 선택하면 동일한 텍스트가 복사되고, 블록 전체를 선택하면 ``` 펜스 대신 점선이 복사됩니다. 일반 터미널 전용이며 네이티브 보기에서는 무시됩니다.",
	},
	"tui.codexResetFireworks": {
		label: "Codex 초기화 불꽃놀이",
		description:
			"Codex 주간 사용량이 예정 외로 초기화되거나 새로 적립된 초기화가 있을 때 화면 상단 3분의 1 영역에 불꽃놀이를 표시합니다(⎋ 키를 누를 때까지 유지).",
	},
	"tui.colorfulMarkdown": {
		label: "컬러 Markdown",
		description:
			"테마의 ANSI 팔레트를 사용해 제목 수준별 색상, 굵게/기울임 텍스트, 인라인 코드 및 표 헤더에 색상을 적용합니다. 끄면 단일 제목 색상과 일반 굵게/기울임만 사용합니다.",
	},
	"tui.copyOnSelect": {
		label: "전체 화면 선택 시 자동 복사",
		description: "전체 화면에서 텍스트를 선택하고 마우스를 놓으면 자동으로 복사합니다(기본값: 켜짐).",
	},
	"tui.exitTranscript": {
		label: "전체 화면 종료 시 대화 기록 출력",
		description: "종료 시 대화 기록을 일반 터미널 화면에 기록합니다. 끄면 기록을 남기지 않고 원래 화면을 복원합니다.",
	},
	"tui.fullscreenMouse": {
		label: "전체 화면 마우스 사용",
		description:
			"대화 기록 텍스트 선택, 스크롤바, 휠 스크롤에 마우스를 사용합니다. 끄면 선택을 터미널에 맡기고 키보드로 스크롤합니다.",
	},
	"tui.hyperlinks": {
		label: "터미널 하이퍼링크",
		description:
			"터미널에서 클릭해 바로 열 수 있도록 경로와 URL을 OSC 8 하이퍼링크로 감쌉니다(auto: 지원 감지, off: 사용 안 함, always: 항상 사용).",
	},
	"tui.imeSafeCursor": {
		label: "IME 안전 프롬프트 레이아웃",
		description:
			"macOS IME 조합 중인 입력 텍스트가 프롬프트 하단 테두리를 밀어내지 않도록 하단 테두리를 별도 행으로 분리합니다.",
	},
	"tui.maxFps": {
		label: "최대 초당 프레임 수",
		description:
			"스트리밍 텍스트를 포함해 TUI가 화면을 다시 그리는 최대 빈도입니다. 키 입력 표시는 30 fps를 유지하므로 입력 중인 창은 계속 빠르게 반응합니다.",
	},
	"tui.maxInlineImageColumns": {
		label: "인라인 이미지 최대 열 너비",
		description:
			"인라인 이미지의 최대 너비(터미널 열 수, 기본값 100)입니다. 0으로 설정하면 터미널 너비 외 별도 제한을 두지 않습니다.",
	},
	"tui.maxInlineImageRows": {
		label: "인라인 이미지 최대 행 높이",
		description:
			"인라인 이미지의 최대 높이(터미널 행 수, 기본값 20)입니다. 0으로 설정하면 뷰포트 기준 제한(터미널 높이의 60%)만 사용합니다.",
	},
	"tui.maxInlineImages": {
		label: "인라인 이미지 최대 개수",
		description:
			"실시간 터미널 그래픽으로 유지할 인라인 이미지의 최대 개수입니다(기본값 8). 초과하면 오래된 이미지가 전체 다시 그리기 시 텍스트 자리표시자로 대체됩니다. 0으로 설정하면 모든 이미지를 제한 없이 유지합니다.",
	},
	"tui.motion": {
		label: "모션",
		description:
			"스피너, 쉬머 및 장식용 깜박임/페이드 효과를 한 번에 제어합니다. 스트리밍 텍스트에는 영향을 주지 않습니다(최대 초당 프레임 수 참조). 스피너 간격을 직접 설정한 경우 해당 설정이 우선 적용됩니다.",
	},
	"tui.mouse": {
		label: "마우스 클릭으로 포커스",
		description:
			"메인 세션에서 마우스 클릭을 가로채 실행 중인 서브에이전트 카드와 HUD 행을 클릭해 포커스하고 마우스를 올리면 대상을 강조합니다. 활성화 시 텍스트 선택은 ⇧+드래그, 휠 스크롤은 ⇧+휠로 동작합니다.",
	},
	"tui.reactions": {
		label: "에이전트 이모지 반응",
		description: "에이전트가 말풍선에 이모지 배지로 사용자 메시지에 반응할 수 있게 합니다.",
	},
	"tui.renderEmbeds": {
		label: "임베드 이미지 및 페이지 렌더링",
		description:
			"에이전트가 <img>로 이미지, <iframe>으로 웹 페이지를 표시할 수 있게 하며, 그래픽을 지원하는 터미널에서 원격 주소를 포함해 불러와 인라인으로 렌더링합니다.",
	},
	"tui.renderMermaid": {
		label: "Mermaid 다이어그램 렌더링",
		description: "Mermaid 펜스 코드 블록을 ASCII 다이어그램으로 렌더링합니다.",
	},
	"tui.renderSvg": {
		label: "SVG 그림 렌더링",
		description:
			"에이전트가 다이어그램과 차트를 SVG로 그리도록 허용하며, 그래픽을 지원하는 터미널에서 인라인 이미지로 렌더링합니다.",
	},
	"tui.resizeScrollback": {
		label: "크기 조정 시 스크롤백 갱신",
		description: "터미널 크기 조정이 완료된 후 터미널 스크롤백에 남아 있는 대화 기록 행을 새로고침하는 방식입니다.",
	},
	"tui.screen": {
		label: "화면 모드",
		description:
			"일반 터미널에서 세션을 그리는 방식입니다(Tern은 자체 렌더링 사용). 인라인 모드는 대화 기록을 터미널 스크롤백에 남기고, 전체 화면 모드는 대체 화면을 사용하여 입력창을 하단에 고정하고 omp 내부에서 기록을 스크롤(PgUp/PgDn, Ctrl+Home/Ctrl+End, 마우스 휠)하며, '전체 화면 종료 시 기록 출력'을 끄지 않으면 종료 시 터미널에 출력합니다. 드래그로 텍스트 선택, 더블 클릭으로 단어 선택, 트리플 클릭으로 줄 선택이 가능하며, ⇧+드래그(iTerm2에서는 Option+드래그)로 omp 선택을 우회할 수 있습니다.",
	},
	"tui.scrollbackRebuild": {
		label: "스크롤백 기록 다시 쓰기",
		description:
			"블록의 최종 형태가 실시간 미리보기를 대체할 때 터미널 스크롤 기록을 지우고 다시 출력합니다. 끄면(기본값) 이전 미리보기 사본이 기록에 남고 최종 내용이 아래에 추가됩니다.",
	},
	"tui.scrollbar": {
		label: "전체 화면 스크롤바",
		description: "내용이 화면을 넘칠 때 전체 화면 스크롤바를 표시합니다(기본값: 켜짐).",
	},
	"tui.showLinkUrl": {
		label: "링크 URL 표시",
		description:
			"이름이 지정된 Markdown 링크 뒤에 대상 URL을 괄호로 표시합니다. 끄면 터미널 하이퍼링크로 라벨을 클릭할 수 있는 환경에서만 URL을 숨깁니다.",
	},
	"tui.spinnerInterval": {
		label: "스피너 간격 (ms)",
		description:
			"터미널 제목을 포함한 모든 스피너의 프레임 간 시간(ms)입니다. 0은 정적 글리프를 표시하며, 미설정 시 모션 설정을 따릅니다.",
	},
	"tui.textSizing": {
		label: "큰 제목 (Kitty)",
		description:
			"Kitty의 OSC 66 텍스트 크기 조정 프로토콜을 사용해 Markdown H1 제목을 2배 크기로 렌더링합니다. Kitty 터미널에서만 적용되며 다른 터미널에서는 무시됩니다. 기본값은 꺼짐입니다.",
	},
	"tui.tight": { label: "조밀한 레이아웃", description: "터미널 출력의 좌우 1칸 가로 여백을 제거합니다." },
	"tui.titlePrefix": {
		label: "터미널 제목 접두사",
		description:
			"omp 터미널 제목 앞에 표시할 텍스트입니다(예: 프로필별 이모지). 비워 두면 접두사를 붙이지 않으며, 확장 기능이 설정한 사용자 지정 제목은 그대로 표시됩니다.",
	},
	"tui.titleSpinner": {
		label: "터미널 제목 스피너",
		description:
			"터미널 제목의 작업 중 상태 스피너에 사용할 글리프 세트입니다(점자 스윕, 차오르는 달, 단일 점 순환 또는 ASCII 안전 선).",
	},
	"tui.titleState": {
		label: "터미널 제목 실행 상태",
		description:
			"터미널 제목 구분 기호에 에이전트 실행 상태를 표시합니다. 작업 중에는 애니메이션 스피너(WSL에서는 정적 ':'), 사용자 차례일 때는 '>', 에이전트가 사용자를 기다릴 때는 '!'가 표시됩니다.",
	},
	"tui.vimMode": {
		label: "Vim 편집 모드",
		description:
			"입력창에서 모달 방식의 Vim 편집을 사용합니다. ⎋ 키로 Insert 모드를 종료하며, Normal 모드에서 hjkl, 0, $, ^, w, b, e, gg, G, 횟수 지정, x/D/C, dd/yy, p, u와 연산자+이동/텍스트 객체(diw, ca(, dap), Visual 선택(v/V), 복사(y), 삭제(d)를 지원합니다.",
	},
	"tui.vimModeDisplay": {
		label: "Vim 모드 표시기",
		description: "상태 표시줄에 현재 Vim 모드를 표시하는 방식입니다.",
	},
	"tui.vimShowCommand": {
		label: "Vim 입력 명령 표시",
		description:
			"Vim의 showcmd처럼 입력 중인 명령(예: 마지막 d 전의 15d)을 상태 표시줄에 표시합니다. 모드 표시기가 숨겨져 있어도 표시됩니다.",
	},
	"tui.vimStartMode": {
		label: "Vim 시작 모드",
		description: "시작 시, 메시지 전송 후, 대화상자 입력란 등 새 프롬프트가 시작될 때 적용할 모드입니다.",
	},
	"tui.vimYankToClipboard": {
		label: "Vim Yank 클립보드 복사",
		description:
			'Vim의 clipboard=unnamed처럼 모든 Vim yank를 시스템 클립보드에도 복사합니다. 끄면 "+y 및 "*y만 복사됩니다.',
	},
	"tui.wheelLines": {
		label: "전체 화면 휠 스크롤 줄 수",
		description: "전체 화면에서 휠 이벤트당 스크롤할 줄 수입니다. 0으로 설정하면 제스처 속도를 따릅니다.",
	},
	"update.auto": {
		label: "자동 업데이트",
		description: "시작 시 백그라운드에서 omp 업데이트를 설치하며, 다음 실행부터 새 버전이 적용됩니다.",
	},
	"update.channel": {
		label: "업데이트 채널",
		description: "omp update 및 시작 시 업데이트 확인에서 사용하는 업데이트 채널입니다.",
	},
	"usage.refreshInterval": {
		label: "할당량 새로고침 주기",
		description:
			"상태 표시줄과 계정 순위를 위해 제공자 할당량 엔드포인트를 폴링하는 빈도입니다. 끄기로 설정하면 백그라운드 폴링 없이 응답 헤더, /usage 수동 새로고침 및 초기화 시점에만 갱신합니다. 인증 브로커를 사용하는 경우 자체 주기로 폴링합니다.",
	},
	"vault.enabled": {
		label: "Obsidian 보관함",
		description:
			"Obsidian CLI를 통해 Obsidian 보관함 콘텐츠를 읽고 편집할 수 있는 내부 URL인 vault://를 활성화합니다. 비활성화하면 vault:// 해석이 거부되고 시스템 프롬프트에서도 vault:// 항목이 제외됩니다.",
	},
	"wait.idleTimeout": {
		label: "대기 유휴 시간 초과",
		description:
			"에이전트 자체 백그라운드 작업 및 서비스에 새 소식이 없을 때 wait가 실행 중 스냅샷을 반환하기 전까지 대기하는 시간입니다. 단계적: 5초 후 연속 대기는 4분. 고정 시간: 매번 해당 시간 대기. 제한 없음: 작업/서비스 종료, 메시지, 스티어링 또는 중단 시에만 종료됩니다. 응답 대기는 단계적 방식을 유지합니다.",
	},
	"web_search.enabled": { label: "웹 검색", description: "실시간 웹 결과를 가져오는 web_search 도구를 활성화합니다." },
	"workspace.additionalDirectories": {
		label: "추가 워크스페이스 디렉터리",
		description:
			"모든 세션에 추가 루트로 포함할 여분의 워크스페이스 디렉터리입니다(다중 루트 워크스페이스). /add-dir 및 /remove-dir로 실시간 관리할 수 있습니다. 상대 경로는 cwd 기준으로 해석되며 절대 경로 사용을 권장합니다. 에이전트는 이러한 루트의 존재를 인지하고 read/grep/glob으로 접근할 수 있습니다.",
	},
	"worktree.base": {
		label: "워크트리 기본 디렉터리",
		description:
			"에이전트가 관리하는 워크트리의 기본 디렉터리로, 작업 격리 사본, `github` PR 체크아웃 및 `omp worktree` 정리가 모두 이곳에서 이루어집니다. 미설정 시 ~/.omp/wt를 사용합니다. 절대 경로 또는 ~ 기준 경로여야 하며 상대 경로는 무시됩니다. OMP_WORKTREE_DIR 환경 변수로 재정의할 수 있습니다.",
	},
	"worktree.cleanSource": {
		label: "/wt 실행 시 원본 체크아웃 정리",
		description:
			"`/wt`로 워크트리를 생성해 변경 사항을 옮긴 후 원본 체크아웃의 추적 변경 사항을 초기화하고 추적되지 않은 파일을 삭제합니다.",
	},
	"worktree.clone": {
		label: "워크트리에 현재 체크아웃 복제",
		description:
			"bash에서 `github pr_checkout` 및 `git worktree add`로 만드는 새 워크트리를 현재 체크아웃의 copy-on-write 복제본으로 시작하여 무시된 빌드 산출물(node_modules, target)을 그대로 유지합니다. 파일 시스템이 복제를 지원하지 않으면 일반 체크아웃으로 대체됩니다.",
	},
	"worktree.onExit": {
		label: "종료 시 워크트리 처리",
		description: "omp 시작 이후(시작 시 또는 `/wt`로) 생성된 워크트리를 종료 시 어떻게 처리할지 설정합니다.",
	},
	"worktree.onStart": {
		label: "시작 시 워크트리 생성",
		description: "새 대화형 세션을 새 연결 워크트리에서 시작할지 설정합니다.",
	},
	"input.continueShortcuts": {
		label: "계속하기 단축 입력",
		description:
			"이 중 하나만 정확히 입력해 제출하면 메시지를 보내지 않고 에이전트를 재개하며 실행 중인 턴을 중단합니다. 선택되지 않은 항목은 일반 메시지로 전송됩니다.",
	},
	relocateForeignReasoning: {
		label: "다른 모델의 추론을 Claude로 전달",
		description:
			"Claude로 전환한 뒤 다른 모델의 추론에 포함된 코드 블록과 기술 메모를 버리지 않고 해당 도구 결과에 유지합니다.",
	},
	"task.pendingJobs": {
		label: "서브에이전트 진행 중 작업 처리",
		description:
			"서브에이전트가 시작한 백그라운드 작업이 아직 실행 중일 때 서브에이전트가 종료되면 어떻게 처리할지 설정합니다.",
	},
	"exa.searchMode": {
		label: "Exa 검색 모드",
		description: "API 키로 Exa 검색을 수행하는 방식을 설정합니다.",
	},
	"display.usage.enabled": {
		label: "사용량 표시줄",
		description: "어시스턴트 응답 아래에 사용량을 표시합니다. 표시할 항목은 '사용량 항목'에서 선택합니다.",
	},
	"display.usage.items": {
		label: "사용량 항목",
		description: "턴 항목은 턴을 마치는 응답 아래에 한 줄로 표시되고, 요청 항목은 각 요청 아래에 한 줄로 표시됩니다.",
	},
	"providers.anthropic.dumpRefusals": {
		label: "거부된 요청 저장",
		description:
			"Claude가 요청을 거부하면 요청 내용과 거부 전에 스트리밍된 응답을 ~/.omp/logs/http-400-requests/에 저장합니다(7일 보관, 총 64 MB 제한). 오류 메시지에 파일 경로가 표시됩니다.",
	},
	"providers.webSearchProviderChoice": {
		label: "모델이 검색 엔진 선택",
		description:
			"요청마다 모델이 웹 검색 체인에서 엔진 하나를 직접 선택하도록 허용합니다. 선택된 엔진은 체인의 나머지 엔진으로 폴백하지 않습니다.",
	},
	"mnemopi.denseMinCosine": {
		label: "밀집 검색 최소 코사인 유사도",
		description: "Mnemopi 밀집 벡터 검색의 최소 코사인 유사도 임곗값입니다.",
	},
	modelPreset: {
		label: "기본 모델 프리셋",
		description: "새 세션에 자동으로 적용할 모델 프리셋 이름입니다.",
	},
	"composer.bar": {
		label: "입력창 상태 바",
		description:
			"네이티브 입력창 바(Tern)에서 모델, 추론 강도, 전송 옆에 표시할 항목입니다. 폴더, 브랜치, PR은 앞쪽에, 비용은 뒤쪽에 고정되며 나머지는 이 순서대로 왼쪽에서 오른쪽으로 표시되고 공간이 좁으면 뒤쪽 항목부터 숨겨집니다.",
	},
	"images.evictionStep": {
		label: "이미지 및 오디오 축출 단계",
		description:
			"대화에 제공자 한도를 초과하는 이미지, 이미지 바이트 또는 디코딩된 오디오가 쌓이면 한도의 이 백분율 단위로 가장 오래된 항목을 제거합니다. 단계가 클수록 한 번에 더 많이 비우지만 프롬프트 캐시를 덜 자주 깨뜨립니다. 0은 초과분만 정확히 제거하여 새 이미지나 녹음마다 캐시가 깨집니다.",
	},
	"providers.geminiStreamToolArguments": {
		label: "Gemini 도구 인수 스트리밍",
		description:
			"Gemini 3+ 도구 호출 인수를 생성되는 대로 스트리밍합니다(Vertex AI, Google AI Ultra). 긴 호출의 진행 상황을 볼 수 있지만 형식 오류가 훨씬 더 자주 발생할 수 있습니다.",
	},
	"live.inputDevice": {
		label: "라이브 마이크",
		description: "이 기기의 라이브 음성 세션에 사용할 마이크 장치 ID입니다. 비워 두면 시스템 기본값을 사용합니다.",
	},
	"live.outputDevice": {
		label: "라이브 스피커",
		description: "이 기기의 라이브 음성 세션에 사용할 스피커 장치 ID입니다. 비워 두면 시스템 기본값을 사용합니다.",
	},
	"live.echoCancellation": {
		label: "라이브 에코 제거",
		description: "이 기기의 마이크 입력에서 통화 음성을 제거하여 헤드폰 없이 스피커로 통화할 수 있게 합니다.",
	},
	"live.noiseSuppression": {
		label: "라이브 소음 억제",
		description: "라이브 통화 중 이 기기 마이크의 지속적인 배경 소음을 억제합니다.",
	},
	"live.autoGain": {
		label: "라이브 자동 게인",
		description: "라이브 통화 중 이 기기 마이크의 음량을 자동으로 균일하게 맞춥니다.",
	},
	"context.applyToolChangesImmediately": {
		label: "도구 변경 사항 즉시 적용",
		description:
			"도구 및 MCP 서버의 활성화, 비활성화, 연결 변경을 모델에 즉시 반영합니다. 변경할 때마다 캐시된 프롬프트 접두사가 다시 작성되어 다음 요청에서 전체 입력 비용이 발생합니다(캐시 무효화). 끄면 캐시가 유효한 동안 변경을 보류하고 모델에 알림만 전달하며, 다음 새로 고침·압축 또는 /reload 시 적용됩니다.",
	},
	"computer.agentCursor": {
		label: "컴퓨터 에이전트 커서",
		description:
			"에이전트가 가리키고 클릭하고 드래그하는 위치에 별도의 애니메이션 커서를 표시합니다(사용자 마우스 포인터는 움직이지 않으며 스크린샷에서 숨겨집니다). 다음 데스크톱 세션부터 적용됩니다.",
	},
	"display.requestStatusDelaySeconds": {
		label: "요청 상태 표시 지연",
		description:
			"응답 진행이 없을 때 아래에 제공자 요청 상태(대기, 재시도 또는 데이터 없음)를 표시하기까지의 대기 시간(초)입니다.",
	},
	"paste.autoFileThreshold": {
		label: "대용량 붙여넣기 파일 첨부 우선",
		description:
			"이 줄 수를 초과하는 붙여넣기에서는 대용량 붙여넣기 메뉴의 맨 위에 '로컬 파일로 첨부'를 배치하고 기본 선택합니다. 0은 기본 순서를 유지합니다.",
	},
	thinkingTitles: {
		label: "요약 대신 사고 제목 표시",
		description:
			"사고 요약 대신 모델이 현재 작업 중인 내용을 짧은 실시간 제목으로 표시합니다(Anthropic API의 Claude 4 이상; 베타, HIPAA 활성화 조직에서는 거부됨).",
	},
	"live.model": {
		label: "라이브 음성 모델",
		description:
			"Stencil Cloud의 라이브 통화에서 사용할 음성 모델입니다. Codex 및 사용자 지정 라이브 엔드포인트는 자체 모델을 사용합니다.",
	},
	"tools.agentCursorStyle": {
		label: "에이전트 커서 스타일",
		description: "터미널 테마와 무관하게 컴퓨터 사용 및 Chrome 릴레이에서 사용할 화살표 스타일입니다.",
	},
	"spotlight.model": {
		label: "Spotlight 모델",
		description:
			"Spotlight에서 사용하는 랭커 모델입니다. 사용자 지정 엔드포인트를 사용할 때는 spotlight.model에 모델 ID를 지정하세요.",
	},
};
