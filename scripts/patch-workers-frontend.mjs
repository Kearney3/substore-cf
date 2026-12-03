import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
const root = process.argv[2];
if (!root) throw new Error('Usage: node scripts/patch-workers-frontend.mjs <frontend checkout>');
const sourceRepository = process.env.GITHUB_REPOSITORY || 'Kearney3/substore-cf';
if (!/^[\w.-]+\/[\w.-]+$/.test(sourceRepository)) throw new Error('Invalid source repository name');
function patch(path, replacements) {
  const file = resolve(root, path);
  let text = readFileSync(file, 'utf8');
  for (const [before, after] of replacements) {
    if (!text.includes(before)) throw new Error(`Official frontend changed: ${path}; review the Workers patch`);
    text = text.replace(before, after);
  }
  writeFileSync(file, text);
}
// The official PWA uses registerType "prompt", but no update prompt is wired up, so a new service worker
// waits behind any open tab or installed app and the precache keeps serving the previous deploy's UI.
// Activate new deploys immediately and reload once when the new worker takes control.
patch('vite.config.ts', [
  ['registerType: "prompt",', 'registerType: "autoUpdate",'],
  ['\n          name: "Sub-Store",', '\n          name: "substore-cf",'],
  ['short_name: "Sub-Store",', 'short_name: "substore-cf",'],
]);
patch('public/manifests.json', [
  ['"name": "Sub-Store"', '"name": "substore-cf"'],
  ['"short_name": "Sub-Store"', '"short_name": "substore-cf"'],
]);
patch('index.html', [['<title>Sub-Store</title>', '<title>substore-cf</title>']]);
patch('src/router/index.ts', [["document.title = 'Sub-Store';", "document.title = 'substore-cf';"]]);
patch('src/views/FilePreview.vue', [[' - Sub-Store`', ' - substore-cf`']]);
patch('src/main.ts', [["import App from './App.vue';", `import App from './App.vue';

if ('serviceWorker' in navigator && navigator.serviceWorker.controller) {
  let reloadedForUpdate = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (reloadedForUpdate) return;
    reloadedForUpdate = true;
    window.location.reload();
  });
}`]]);
patch('src/views/editor/ActionBlock.vue', [
  ["import i18nFile from '@/locales/zh';", "import i18nFile from '@/locales/zh';\nimport { useGlobalStore } from '@/store/global';"],
  ["Object.keys(i18nFile.editorPage.subConfig.nodeActions).map(type =>", "Object.keys(i18nFile.editorPage.subConfig.nodeActions).filter(type => { const feature = useGlobalStore().env.feature; if (!feature?.workers) return true; if (type === 'Response Transformer') return feature.responseScripts === true; if (type.includes('Script')) return (sourceType === 'file' ? feature.fileScripts : feature.nodeScripts) === true; return true; }).map(type =>"],
  ['<div v-if="actionTip" class="action-block-tip">', '<div v-if="useGlobalStore().env.feature?.workers" class="action-block-tip">{{ useGlobalStore().env.feature?.scripts ? \'脚本在 QuickJS 沙箱执行，可使用后端配置的代理和 MMDB 查询。脚本大小和运行时间有限制。\' : \'此后端暂不支持自定义脚本。\' }}</div>\n    <div v-if="actionTip" class="action-block-tip">'],
]);
patch('src/views/SyncEditor.vue', [
  ['env.value.backend !== "Node"', 'env.value.backend !== "Node" && !env.value?.feature?.artifactCron'],
]);
const syncEditorPath = resolve(root, 'src/views/SyncEditor.vue');
let syncEditor = readFileSync(syncEditorPath, 'utf8');
const cronInputEnd = 'v-model.trim="form.cron"';
if (!syncEditor.includes(cronInputEnd)) throw new Error('Review official cron editor');
// Put the platform constraint next to the native cron editor, preserving its form and validation.
syncEditor = syncEditor.replace('class="cron-wrapper" prop="cron">', 'class="cron-wrapper" prop="cron">\n          <p v-if="env?.feature?.artifactCron">定时任务时区：{{ env?.meta?.workers?.cronTimezone }}；最短间隔 5 分钟。</p>');
writeFileSync(syncEditorPath, syncEditor);
patch('src/views/Sync.vue', [
  ['import { ref, computed, toRaw, onMounted, watch } from "vue";', 'import { ref, computed, toRaw, onMounted, watch } from "vue";\nimport workersRequest from "@/api";'],
  ['<div class="subs-list-wrapper"', `<details v-if="env?.feature?.artifactCron" style="margin: 12px" @toggle="loadWorkersTasks">
      <summary>后台任务状态</summary>
      <p v-if="workersTasksError">{{ workersTasksError }}</p>
      <p v-for="task in workersTasks" :key="task.name">{{ task.name }} · {{ task.status }} · {{ task.error || new Date(task.next_run).toLocaleString() }}</p>
      <p v-for="notice in workersNotifications" :key="notice.id">通知 · {{ notice.status }} · {{ notice.error }}</p>
      <p v-if="!workersTasks.length && !workersTasksError">暂无定时任务</p>
    </details>\n    <div class="subs-list-wrapper"`],
  ['const isNodeBackend = computed(', `const workersTasks = ref<any[]>([]);
const workersNotifications = ref<any[]>([]);
const workersTasksError = ref("");
const loadWorkersTasks = async (event: Event) => {
  if (!(event.target as HTMLDetailsElement).open) return;
  try {
    const response = await workersRequest({ url: "/api/workers/tasks", method: "get" });
    workersTasks.value = response?.data?.data?.tasks || [];
    workersNotifications.value = response?.data?.data?.notifications || [];
    workersTasksError.value = "";
  } catch { workersTasksError.value = "无法读取后台任务状态"; }
};
const isNodeBackend = computed(`],
]);
patch('src/views/settings/AboutUs.vue', [
  ['</template>', `<p style="text-align:center"><a href="https://github.com/${sourceRepository}" target="_blank" rel="noopener noreferrer">substore-cf 源码 · AGPL-3.0</a></p>\n</template>`],
]);
patch('src/types/store/globalStore.d.ts', [["| 'Node';", "| 'Node' | 'CloudflareWorkers';"]]);
// The native backend-path dialog must also appear on direct management-page visits.
const appPath = resolve(root, 'src/App.vue');
const appSource = readFileSync(appPath, 'utf8');
if (!appSource.includes("route.path === '/subs'")) throw new Error('Review official access dialog changes');
writeFileSync(appPath, appSource.replaceAll("route.path === '/subs'", "route.path !== '/404'"));
for (const path of ['src/views/share/ShareEditorPage.vue', 'src/components/ShareListItem.vue']) {
  patch(path, [['env.value?.meta?.node?.env?.SUB_STORE_FRONTEND_BACKEND_PATH || ""', 'env.value?.meta?.workers?.secretPath || env.value?.meta?.node?.env?.SUB_STORE_FRONTEND_BACKEND_PATH || ""']]);
}
// Normalize the API host before and after removing the management path.
patch('src/utils/share.ts', [[
  "  const publicHost = normalizedShareBaseUrl\n    || (host.endsWith(secretPath) ? host.slice(0, -secretPath.length) : host);",
  "  const apiHost = normalizeShareBaseUrl(host);\n  const publicHost = normalizedShareBaseUrl || normalizeShareBaseUrl(\n    secretPath && apiHost.endsWith(secretPath) ? apiHost.slice(0, -secretPath.length) : apiHost,\n  );",
]]);
for (const [path, env] of [
  ['src/views/SubEditor.vue', 'globalStore.env'],
  ['src/views/FileEditor.vue', 'globalStore.env'],
  ['src/views/My.vue', 'backendEnv.value'],
]) {
  const entry = 'const proxyTips = () => {';
  patch(path, [[entry, `${entry}
  if (${env}.feature?.workers) {
    Dialog({
      title: 'Workers 出站代理',
      content: ${env}.feature?.proxyPolicy
        ? '填写管理员配置的代理别名。填写 DIRECT 可直连。'
        : '当前 Worker 尚未配置出站代理。留空或填写 DIRECT 可直连。',
      noCancelBtn: true,
    });
    return;
  }`]]);
}
console.log('Applied Workers capability and source notices to the official frontend.');
