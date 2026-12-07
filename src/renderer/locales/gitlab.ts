import type { Language } from "../../shared/languages";

const operations: Record<string, [string, string, string, string, string]> = {
	read_changes: ["Read changes", "读取改动", "Прочитать изменения", "อ่านการเปลี่ยนแปลง", "변경 사항 읽기"],
	read_mr: ["Read merge request", "读取合并请求", "Прочитать запрос на слияние", "อ่านคำขอผสาน", "병합 요청 읽기"],
	repo_view: ["View project", "查看项目", "Открыть проект", "ดูโครงการ", "프로젝트 보기"],
	file_read: ["Read file", "读取文件", "Прочитать файл", "อ่านไฟล์", "파일 읽기"],
	issue_view: ["View issue", "查看议题", "Открыть задачу", "ดูอิสชู", "이슈 보기"],
	mr_create: ["Create merge request", "创建合并请求", "Создать запрос на слияние", "สร้างคำขอผสาน", "병합 요청 생성"],
	mr_update: [
		"Update merge request",
		"更新合并请求",
		"Изменить запрос на слияние",
		"แก้ไขคำขอผสาน",
		"병합 요청 업데이트",
	],
	mr_checkout: [
		"Check out merge request",
		"检出合并请求",
		"Переключиться на ветку запроса",
		"เช็กเอาต์คำขอผสาน",
		"병합 요청 체크아웃",
	],
	mr_push: [
		"Push merge request branch",
		"推送合并请求分支",
		"Отправить ветку запроса",
		"พุชสาขาคำขอผสาน",
		"병합 요청 브랜치 푸시",
	],
	mr_discussions: ["Read discussions", "读取讨论", "Прочитать обсуждения", "อ่านการสนทนา", "토론 읽기"],
	mr_note: ["Add comment", "添加评论", "Добавить комментарий", "เพิ่มความคิดเห็น", "댓글 추가"],
	mr_discussion_resolve: ["Resolve discussion", "解决讨论", "Закрыть обсуждение", "ปิดการสนทนา", "토론 해결"],
	search_mrs: ["Find merge requests", "搜索合并请求", "Найти запросы на слияние", "ค้นหาคำขอผสาน", "병합 요청 찾기"],
	search_issues: ["Find issues", "搜索议题", "Найти задачи", "ค้นหาอิสชู", "이슈 찾기"],
	search_code: ["Search code", "搜索代码", "Найти код", "ค้นหาโค้ด", "코드 검색"],
	search_commits: ["Find commits", "搜索提交", "Найти коммиты", "ค้นหาคอมมิต", "커밋 찾기"],
	search_projects: ["Find projects", "搜索项目", "Найти проекты", "ค้นหาโครงการ", "프로젝트 찾기"],
	pipeline_list: ["List pipelines", "列出流水线", "Список конвейеров", "แสดงไปป์ไลน์", "파이프라인 목록"],
	pipeline_view: ["View pipeline", "查看流水线", "Открыть конвейер", "ดูไปป์ไลน์", "파이프라인 보기"],
	pipeline_watch: ["Watch pipeline", "跟踪流水线", "Следить за конвейером", "ติดตามไปป์ไลน์", "파이프라인 모니터링"],
	job_log: ["Read job log", "读取作业日志", "Прочитать журнал задания", "อ่านบันทึกงาน", "작업 로그 읽기"],
	job_retry: ["Retry job", "重试作业", "Повторить задание", "ลองรันงานอีกครั้ง", "작업 재시도"],
	ci_lint: ["Validate CI configuration", "验证 CI 配置", "Проверить настройки CI", "ตรวจการตั้งค่า CI", "CI 구성 검사"],
};

export function gitlabLabels(language: Language): Record<string, string> {
	const index = { en: 0, zh: 1, ru: 2, th: 3, ko: 4 }[language];
	return Object.fromEntries(Object.entries(operations).map(([name, labels]) => [`gitlab.op.${name}`, labels[index]]));
}
