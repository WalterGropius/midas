// MIDAS — who may read what.
//
// Tables are `public` so the engine and the UI can subscribe to them, and
// anyone who knows the database name can connect. These row rules decide what a
// connection then receives: a stranger gets nothing that belongs to an owner.
//
//   owner's rows      session, session_lease, session_market, seed_file, decision,
//                     trade_order, venue_fill, position, equity_point, activity,
//                     agent_task, mem_node, mem_edge, decision_score,
//                     reconcile_day → the owner, admins and the engine
//   deployment's rows the same tables at sessionId 0, engine_heartbeat,
//                     equity_order → anyone with a role
//   operator          your own row; operator_list shows an admin all of them
//   everything else   markets, news, forecasts, agents, scores: no owner, readable
//                     by anyone. A new table is in this group until it gets a rule.
//
// Measured on 2.10.1, 2026-12-21, for whoever edits this:
//  · a subscription refuses a rule without an equality join on indexed columns,
//    so the docs' "JOIN admin WHERE admin.identity = :sender" works in one-off
//    SQL and then fails here. session_access exists to give every rule that join.
//  · session_access has to come first in the join, or the same error returns.
//  · a rule may only join a public table, so session_access carries its own rule.
//  · the publisher's identity and SQL from the CLI as owner skip every rule.
import { t } from 'spacetimedb/server';
import spacetimedb, { operatorRow } from './schema';

const rule = (sql: string) => spacetimedb.clientVisibilityFilter.sql(sql);

const bySession = (tableName: string, column = 'session_id') =>
  rule(
    `SELECT t.* FROM session_access a JOIN "${tableName}" t ON a.session_id = t.${column} WHERE a.viewer = :sender`
  );

export const ownOperatorRow = rule('SELECT * FROM operator WHERE identity = :sender');
export const ownAccessRows = rule('SELECT * FROM session_access WHERE viewer = :sender');

export const sessionRows = bySession('session', 'id');
export const sessionLeaseRows = bySession('session_lease');
export const sessionMarketRows = bySession('session_market');
export const seedFileRows = bySession('seed_file');
export const decisionRows = bySession('decision');
export const tradeOrderRows = bySession('trade_order');
export const venueFillRows = bySession('venue_fill');
export const positionRows = bySession('position');
export const equityPointRows = bySession('equity_point');
export const activityRows = bySession('activity');
export const agentTaskRows = bySession('agent_task');
export const memNodeRows = bySession('mem_node');
export const memEdgeRows = bySession('mem_edge');
export const decisionScoreRows = bySession('decision_score');
export const reconcileDayRows = bySession('reconcile_day');
export const engineHeartbeatRows = bySession('engine_heartbeat');
export const equityOrderRows = bySession('equity_order');

// A rule cannot refer to its own table, so "an admin sees every operator" has
// to be a view.
export const operatorList = spacetimedb.view(
  { name: 'operator_list', public: true },
  t.array(operatorRow),
  ctx => (ctx.db.operator.identity.find(ctx.sender)?.role === 'admin' ? [...ctx.db.operator.iter()] : [])
);
