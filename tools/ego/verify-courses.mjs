// 核对两门课的完成情况：打开学习内容页，统计每个单元的「已完成」状态。
// 用法：ego-browser nodejs < tools/ego/verify-courses.mjs
const { readFile } = await import('node:fs/promises');
const { homedir } = await import('node:os');

const REPO = homedir() + '/code/yuketang-jiaoben';
const TARGETS = JSON.parse(await readFile(REPO + '/tools/ego/targets.json', 'utf8'));
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const task = await takeOverTaskSpace(TARGETS.space);
const p1 = task.page('p1');
const result = { ts: new Date().toISOString(), courses: [] };

for (const course of TARGETS.courses) {
  const entry = { id: course.id, name: course.name };
  try {
    await p1.goto('https://www.yuketang.cn/v2/web/studentLog/' + course.id
      + '?university_id=2656&platform_id=3&classroom_id=' + course.id + '&content_url=&tab=content',
      { waitUntil: 'load', timeout: 30000 });
    await sleep(6000);
    const stats = await p1.evaluate(() => {
      const frame = document.querySelector('iframe');
      const doc = frame?.contentDocument;
      const leaves = doc ? [...doc.querySelectorAll('.leaf-detail')] : [];
      const videos = leaves.filter(d => /icon--shipin/.test(d.innerHTML));
      const typeOf = (d) => {
        const icon = d.querySelector('i.iconfont')?.className || '';
        if (icon.includes('shipin')) return 'video';
        if (icon.includes('kaoshi')) return 'exam';
        if (icon.includes('zuoye')) return 'homework';
        if (icon.includes('tuwen')) return 'reading';
        if (icon.includes('taolun')) return 'discussion';
        return 'other';
      };
      const unfinished = leaves
        .filter(d => !/已完成/.test(d.innerText))
        .map(d => ({
          type: typeOf(d),
          title: d.querySelector('.title')?.innerText?.trim() || '',
          status: d.innerText.replace(/\s+/g, ' ').trim().slice(-12),
        }));
      const byType = {};
      unfinished.forEach(u => { byType[u.type] = (byType[u.type] || 0) + 1; });
      return {
        total: leaves.length,
        done: leaves.filter(d => /已完成/.test(d.innerText)).length,
        videoTotal: videos.length,
        videoDone: videos.filter(d => /已完成/.test(d.innerText)).length,
        unfinished: unfinished.slice(0, 5),
        unfinishedByType: byType,
        unfinishedCount: unfinished.length,
      };
    });
    Object.assign(entry, stats);
    entry.complete = stats.unfinishedCount === 0;
  } catch (err) {
    entry.error = String(err).slice(0, 140);
  }
  result.courses.push(entry);
}
console.log(JSON.stringify(result, null, 2));
