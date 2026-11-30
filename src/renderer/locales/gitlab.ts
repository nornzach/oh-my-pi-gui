import type { Language } from "../../shared/languages";

const operations: Record<string, [string, string, string, string]> = {
	read_changes: ["Read changes", "读取改动", "Прочитать изменения", "อ่านการเปลี่ยนแปลง"],
	read_mr: ["Read merge request", "读取合并请求", "Прочитать запрос на слияние", "อ่านคำขอผสาน"],
	repo_view: ["View project", "查看项目", "Открыть проект", "ดูโครงการ"],
	file_read: ["Read file", "读取文件", "Прочитать файл", "อ่านไฟล์"],
	issue_view: ["View issue", "查看议题", "Открыть задачу", "ดูอิสชู"],
	mr_create: ["Create merge request", "创建合并请求", "Создать запрос на слияние", "สร้างคำขอผสาน"],
	mr_update: ["Update merge request", "更新合并请求", "Изменить запрос на слияние", "แก้ไขคำขอผสาน"],
	mr_checkout: ["Check out merge request", "检出合并请求", "Переключиться на ветку запроса", "เช็กเอาต์คำขอผสาน"],
	mr_push: ["Push merge request branch", "推送合并请求分支", "Отправить ветку запроса", "พุชสาขาคำขอผสาน"],
	mr_discussions: ["Read discussions", "读取讨论", "Прочитать обсуждения", "อ่านการสนทนา"],
	mr_note: ["Add comment", "添加评论", "Добавить комментарий", "เพิ่มความคิดเห็น"],
	mr_discussion_resolve: ["Resolve discussion", "解决讨论", "Закрыть обсуждение", "ปิดการสนทนา"],
	search_mrs: ["Find merge requests", "搜索合并请求", "Найти запросы на слияние", "ค้นหาคำขอผสาน"],
	search_issues: ["Find issues", "搜索议题", "Найти задачи", "ค้นหาอิสชู"],
	search_code: ["Search code", "搜索代码", "Найти код", "ค้นหาโค้ด"],
	search_commits: ["Find commits", "搜索提交", "Найти коммиты", "ค้นหาคอมมิต"],
	search_projects: ["Find projects", "搜索项目", "Найти проекты", "ค้นหาโครงการ"],
	pipeline_list: ["List pipelines", "列出流水线", "Список конвейеров", "แสดงไปป์ไลน์"],
	pipeline_view: ["View pipeline", "查看流水线", "Открыть конвейер", "ดูไปป์ไลน์"],
	pipeline_watch: ["Watch pipeline", "跟踪流水线", "Следить за конвейером", "ติดตามไปป์ไลน์"],
	job_log: ["Read job log", "读取作业日志", "Прочитать журнал задания", "อ่านบันทึกงาน"],
	job_retry: ["Retry job", "重试作业", "Повторить задание", "ลองรันงานอีกครั้ง"],
	ci_lint: ["Validate CI configuration", "验证 CI 配置", "Проверить настройки CI", "ตรวจการตั้งค่า CI"],
};

export function gitlabLabels(language: Language): Record<string, string> {
	const index = { en: 0, zh: 1, ru: 2, th: 3 }[language];
	return Object.fromEntries(Object.entries(operations).map(([name, labels]) => [`gitlab.op.${name}`, labels[index]]));
}
