// Probe for test-disposable-db-guard.ts (section G). Import order is the whole point: the guard, then the spy, then the module that creates the application's
// database pool and Prisma client. If the guard refuses, nothing after its import is evaluated; if it passes, the pool appears only AFTER "identity proven".
import './require-disposable-db.js'; // MUST stay the first import
import './guard-order-spy.js';
import prisma from '../src/config/database.js';

console.log(`GUARD-ORDER: probe body ran (prisma client ${typeof prisma === 'object' ? 'created' : 'missing'})`);
await prisma.$disconnect();
