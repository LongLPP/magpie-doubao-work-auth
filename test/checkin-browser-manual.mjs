/**
 * 手动联调：给一个保管库里的账号开无头浏览器打开活动页，看签到卡片长什么样。
 * 默认只回查、不点击（queryOnly），不会消耗当天的领取资格。
 *
 *   node test/checkin-browser-manual.mjs <uid>            # 只看卡片状态，不点
 *   node test/checkin-browser-manual.mjs <uid> --click    # 真点（一天只该点一次）
 */
import { DesktopSession } from '../lib/session.mjs'
import { browserCheckin } from '../lib/checkin-browser.mjs'

const uid = process.argv[2]
if (!uid) {
  console.error('用法：node test/checkin-browser-manual.mjs <uid> [--click]')
  process.exit(1)
}
const click = process.argv.includes('--click')

const session = new DesktopSession({ uid })
await session.ready()
console.log('账号', session.binding.uid, '| 客户端版本', session.clientVersion, '| Cookie 条数', session.jar?.cookies?.size)

const started = Date.now()
const result = await browserCheckin(session, { queryOnly: !click })
console.log(`耗时 ${Date.now() - started}ms`, JSON.stringify(result, null, 2))
