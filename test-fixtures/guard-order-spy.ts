// Test-only observer for test-disposable-db-guard.ts (section G): it records WHEN the database driver is used, so the test can prove that nothing creates a pool or
// connects before the disposable-database guard has passed. It imports the guard first (a module is evaluated once, so this adds nothing), then replaces pg.Pool with a
// subclass that announces its creation and wraps Client.connect to announce connection attempts. It prints no URL and no option.
import './require-disposable-db.js';
import pg from 'pg';

console.log('GUARD-ORDER: spy loaded');
const RealPool = pg.Pool;
class SpiedPool extends RealPool {
  constructor(options?: pg.PoolConfig) {
    console.log('GUARD-ORDER: pool created');
    super(options);
  }
}
(pg as unknown as { Pool: typeof pg.Pool }).Pool = SpiedPool as typeof pg.Pool;
const realConnect = pg.Client.prototype.connect;
(pg.Client.prototype as unknown as { connect: (...args: unknown[]) => unknown }).connect = function (this: pg.Client, ...args: unknown[]) {
  console.log('GUARD-ORDER: client connect');
  return (realConnect as (...a: unknown[]) => unknown).apply(this, args);
};
