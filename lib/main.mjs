import { bootstrapFromFixtures } from './domain/bootstrap.mjs';
import { createScheduleServer } from './server.mjs';

const port = Number(process.env.PORT ?? 8080);
const { schedule } = await bootstrapFromFixtures({ ingestSignals: true });
const server = createScheduleServer(schedule);

server.listen(port, () => {
  console.log(`调度后端已启动：http://localhost:${port}`);
  console.log('查询示例：/views/on-water /views/duty-boats /views/release-gaps /groups/R-8');
});
