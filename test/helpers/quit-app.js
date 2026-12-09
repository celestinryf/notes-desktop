'use strict';

async function quitApp(app, waitMs = 10000) {
  const proc = app.process();
  const running = () => proc.exitCode === null && proc.signalCode === null;
  const gone = new Promise((resolve) => { if (running()) proc.once('exit', resolve); else resolve(); });
  app.evaluate(({ app: a }) => { setTimeout(() => a.exit(0), 50); }).catch(() => {});
  let timer;
  await Promise.race([gone, new Promise((resolve) => { timer = setTimeout(resolve, waitMs); })]);
  clearTimeout(timer);
  const stuck = running();
  if (stuck) proc.kill('SIGKILL');
  await gone;
  return stuck;
}

module.exports = { quitApp };
