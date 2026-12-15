-- 数据库A组（最小对照）SQLite 结构，9号维护。
-- 目的：在不具备三组织独立账本与共同背书的前提下，保留相同的业务规则：
--   主管/agent权限、审批快照绑定、一审批一凭证、预算事务、requestId幂等、供应商唯一接单。
-- 约定：所有交易号以 'local-' 开头，绝不冒充链上VALID；事务计划见 tx-plan.md。
-- 字段与链码对象的映射见 tx-plan.md §2。

PRAGMA foreign_keys = ON;

-- 任务：链下对象，A组本地保存以便校验授权预算与任务一致（链码不存Task）。
CREATE TABLE tasks (
  task_id             TEXT PRIMARY KEY,
  grant_id            TEXT NOT NULL UNIQUE,
  principal_id        TEXT NOT NULL,
  requirement_text    TEXT NOT NULL CHECK (length(trim(requirement_text)) BETWEEN 1 AND 4000),
  product_id          TEXT NOT NULL,
  quantity            INTEGER NOT NULL CHECK (quantity >= 1),
  budget_limit        INTEGER NOT NULL CHECK (budget_limit >= 1),
  max_delivery_days   INTEGER NOT NULL CHECK (max_delivery_days >= 0),
  min_warranty_months INTEGER NOT NULL CHECK (min_warranty_months >= 0),
  preference          TEXT NOT NULL CHECK (preference = 'FASTEST_DELIVERY'),
  created_at          TEXT NOT NULL
) STRICT;

-- 授权：CreateGrant 的本地等价物。budget_used 只能通过条件更新推进（见 tx-plan T5）。
CREATE TABLE grants (
  grant_id         TEXT PRIMARY KEY,
  task_id          TEXT NOT NULL REFERENCES tasks(task_id),
  principal_id     TEXT NOT NULL,
  agent_identity   TEXT NOT NULL CHECK (length(agent_identity) > 0),
  allowed_suppliers TEXT NOT NULL CHECK (json_valid(allowed_suppliers) AND json_array_length(allowed_suppliers) BETWEEN 1 AND 20),
  allowed_actions  TEXT NOT NULL CHECK (json_valid(allowed_actions) AND json_array_length(allowed_actions) = 1 AND json_extract(allowed_actions, '$[0]') = 'CREATE_ORDER'),
  budget_limit     INTEGER NOT NULL CHECK (budget_limit >= 1),
  budget_used      INTEGER NOT NULL DEFAULT 0 CHECK (budget_used >= 0),
  policy_version   TEXT NOT NULL CHECK (policy_version = 'v1'),
  status           TEXT NOT NULL CHECK (status IN ('Active', 'Revoked')),
  tx_id            TEXT NOT NULL CHECK (tx_id LIKE 'local-%'),
  updated_tx_id    TEXT CHECK (updated_tx_id IS NULL OR updated_tx_id LIKE 'local-%'),
  created_at       TEXT NOT NULL,
  CHECK (budget_used <= budget_limit)
) STRICT;

-- 方案：链下对象，审批从中取快照，避免审批时再读可变输入。
CREATE TABLE plans (
  plan_id       TEXT PRIMARY KEY,
  task_id       TEXT NOT NULL REFERENCES tasks(task_id),
  grant_id      TEXT NOT NULL REFERENCES grants(grant_id),
  plan_snapshot TEXT NOT NULL CHECK (json_valid(plan_snapshot)),
  plan_hash     TEXT NOT NULL CHECK (length(plan_hash) = 64 AND plan_hash NOT GLOB '*[^0-9a-f]*'),
  rationale     TEXT NOT NULL CHECK (length(trim(rationale)) BETWEEN 1 AND 4000),
  quote_refs    TEXT NOT NULL CHECK (json_valid(quote_refs) AND json_array_length(quote_refs) BETWEEN 1 AND 20),
  status        TEXT NOT NULL CHECK (status IN ('PendingApproval', 'Approved')),
  created_at    TEXT NOT NULL
) STRICT;

-- 审批：plan_id 唯一映射用于“同一方案换 approvalId”冲突判断；快照不可变。
CREATE TABLE approvals (
  approval_id        TEXT PRIMARY KEY,
  grant_id           TEXT NOT NULL REFERENCES grants(grant_id),
  plan_snapshot      TEXT NOT NULL CHECK (json_valid(plan_snapshot)),
  plan_hash          TEXT NOT NULL CHECK (length(plan_hash) = 64 AND plan_hash NOT GLOB '*[^0-9a-f]*'),
  supplier_id        TEXT NOT NULL,
  amount             INTEGER NOT NULL CHECK (amount >= 1 AND amount = json_extract(plan_snapshot, '$.amount')),
  approver_identity  TEXT NOT NULL,
  permit_id          TEXT NOT NULL DEFAULT '',
  status             TEXT NOT NULL CHECK (status = 'Approved'),
  tx_id              TEXT NOT NULL CHECK (tx_id LIKE 'local-%'),
  updated_tx_id      TEXT CHECK (updated_tx_id IS NULL OR updated_tx_id LIKE 'local-%'),
  created_at         TEXT NOT NULL
) STRICT;

-- 链上 planID→existing approvalId 的唯一映射在本地等价物：一个方案只能绑定一个审批编号。
CREATE TABLE plan_approval_map (
  plan_id     TEXT PRIMARY KEY REFERENCES plans(plan_id),
  approval_id TEXT NOT NULL UNIQUE,
  created_at  TEXT NOT NULL
) STRICT;

-- 凭证：UNIQUE(approval_id) 即“一审批最多一凭证”。
CREATE TABLE permits (
  permit_id      TEXT PRIMARY KEY,
  approval_id    TEXT NOT NULL UNIQUE REFERENCES approvals(approval_id),
  grant_id       TEXT NOT NULL REFERENCES grants(grant_id),
  agent_identity TEXT NOT NULL,
  supplier_id    TEXT NOT NULL CHECK (supplier_id <> ''),
  action         TEXT NOT NULL CHECK (action = 'CREATE_ORDER'),
  plan_hash      TEXT NOT NULL CHECK (length(plan_hash) = 64 AND plan_hash NOT GLOB '*[^0-9a-f]*'),
  amount         INTEGER NOT NULL CHECK (amount >= 1),
  execution_id   TEXT NOT NULL DEFAULT '',
  status         TEXT NOT NULL CHECK (status IN ('Active', 'Consumed', 'Revoked')),
  tx_id          TEXT NOT NULL CHECK (tx_id LIKE 'local-%'),
  updated_tx_id  TEXT CHECK (updated_tx_id IS NULL OR updated_tx_id LIKE 'local-%'),
  created_at     TEXT NOT NULL
) STRICT;

-- 执行：UNIQUE(caller_identity, request_id) 即“真实身份+requestId”幂等键；order_id 唯一防重复下单。
CREATE TABLE executions (
  execution_id     TEXT PRIMARY KEY,
  order_id         TEXT NOT NULL UNIQUE REFERENCES orders(order_id) DEFERRABLE INITIALLY DEFERRED,
  request_id       TEXT NOT NULL,
  caller_identity  TEXT NOT NULL,
  payload_hash     TEXT NOT NULL CHECK (length(payload_hash) = 64 AND payload_hash NOT GLOB '*[^0-9a-f]*'),
  permit_id        TEXT NOT NULL REFERENCES permits(permit_id),
  grant_id         TEXT NOT NULL REFERENCES grants(grant_id),
  approval_id      TEXT NOT NULL REFERENCES approvals(approval_id),
  plan_hash        TEXT NOT NULL CHECK (length(plan_hash) = 64 AND plan_hash NOT GLOB '*[^0-9a-f]*'),
  tx_id            TEXT NOT NULL CHECK (tx_id LIKE 'local-%'),
  created_at       TEXT NOT NULL,
  UNIQUE (caller_identity, request_id)
) STRICT;

-- 订单：supplier_confirmation 用列保存，ConfirmationId 唯一。
-- execution_id 同样用可延迟外键，配合 executions.order_id 在同一事务内互相引用。
CREATE TABLE orders (
  order_id             TEXT PRIMARY KEY,
  execution_id         TEXT NOT NULL UNIQUE REFERENCES executions(execution_id) DEFERRABLE INITIALLY DEFERRED,
  permit_id            TEXT NOT NULL REFERENCES permits(permit_id),
  supplier_id          TEXT NOT NULL,
  plan_snapshot        TEXT NOT NULL CHECK (json_valid(plan_snapshot)),
  plan_hash            TEXT NOT NULL CHECK (length(plan_hash) = 64 AND plan_hash NOT GLOB '*[^0-9a-f]*'),
  amount               INTEGER NOT NULL CHECK (amount >= 1 AND amount = json_extract(plan_snapshot, '$.amount')),
  status               TEXT NOT NULL CHECK (status IN ('PendingSupplier', 'Confirmed')),
  confirmation_id      TEXT UNIQUE,
  supplier_identity    TEXT,
  confirm_tx_id        TEXT CHECK (confirm_tx_id IS NULL OR confirm_tx_id LIKE 'local-%'),
  tx_id                TEXT NOT NULL CHECK (tx_id LIKE 'local-%'),
  created_at           TEXT NOT NULL,
  CHECK (
    (status = 'PendingSupplier' AND confirmation_id IS NULL AND supplier_identity IS NULL AND confirm_tx_id IS NULL)
    OR (status = 'Confirmed' AND confirmation_id IS NOT NULL AND supplier_identity IS NOT NULL AND confirm_tx_id IS NOT NULL)
  )
) STRICT;

-- 供应商本地接单：order_id 为主键即“同一订单只接一次”，重启补扫也不重复。
CREATE TABLE supplier_receipts (
  order_id        TEXT PRIMARY KEY REFERENCES orders(order_id),
  confirmation_id TEXT NOT NULL UNIQUE,
  created_at      TEXT NOT NULL
) STRICT;

-- 证据登记：登记方链下保存文件，表中只存服务端计算的摘要。
CREATE TABLE evidence (
  evidence_id         TEXT PRIMARY KEY,
  order_id            TEXT NOT NULL REFERENCES orders(order_id),
  kind                TEXT NOT NULL CHECK (kind IN ('QUOTE_SNAPSHOT', 'AGENT_TRACE', 'EXECUTION_LOG')),
  sha256              TEXT NOT NULL CHECK (length(sha256) = 64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
  registrant_identity TEXT NOT NULL,
  content_path        TEXT,
  tx_id               TEXT NOT NULL CHECK (tx_id LIKE 'local-%'),
  created_at          TEXT NOT NULL
) STRICT;

-- 发起记录：本地事务无“提交待查”，但保留发起与失败原因，便于与真实服务对照。
CREATE TABLE operations (
  operation_id  TEXT PRIMARY KEY,
  identity      TEXT NOT NULL,
  action        TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  input_digest  TEXT NOT NULL CHECK (length(input_digest) = 64),
  status        TEXT NOT NULL CHECK (status IN ('VALID', 'INVALID')),
  tx_id         TEXT CHECK (tx_id IS NULL OR tx_id LIKE 'local-%'),
  resource_type TEXT CHECK (resource_type IS NULL OR resource_type IN ('Grant', 'Approval', 'Permit', 'Execution', 'Order', 'Evidence')),
  resource_id   TEXT,
  request_id    TEXT,
  error_code    TEXT,
  error_message TEXT,
  retryable     INTEGER NOT NULL DEFAULT 0 CHECK (retryable IN (0, 1)),
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  UNIQUE (identity, action, idempotency_key)
) STRICT;

CREATE INDEX idx_plans_task ON plans(task_id);
CREATE INDEX idx_approvals_grant ON approvals(grant_id);
CREATE INDEX idx_permits_grant ON permits(grant_id);
CREATE INDEX idx_executions_permit ON executions(permit_id);
CREATE INDEX idx_orders_supplier ON orders(supplier_id, status);

-- 授权预算必须与任务一致（对应链码 CreateGrant 的校验，CHECK 不能跨表，用触发器）。
CREATE TRIGGER trg_grant_matches_task
BEFORE INSERT ON grants
FOR EACH ROW
WHEN NOT EXISTS (
  SELECT 1 FROM tasks
   WHERE task_id = NEW.task_id
     AND grant_id = NEW.grant_id
     AND budget_limit = NEW.budget_limit
     AND principal_id = NEW.principal_id
)
BEGIN
  SELECT RAISE(ABORT, 'INVALID_ARGUMENT:grant与任务不一致');
END;

-- 父授权撤销后不允许发证（对应契约 B3 约束）。
CREATE TRIGGER trg_permit_requires_active_grant
BEFORE INSERT ON permits
FOR EACH ROW
WHEN (SELECT status FROM grants WHERE grant_id = NEW.grant_id) <> 'Active'
BEGIN
  SELECT RAISE(ABORT, 'GRANT_REVOKED:父授权不可用');
END;

-- 凭证必须由审批派生：关键字段不得与审批/授权不一致（对应“复制凭证、改金额、换供应商”场景）。
CREATE TRIGGER trg_permit_matches_approval
BEFORE INSERT ON permits
FOR EACH ROW
WHEN EXISTS (
  SELECT 1 FROM approvals a
    JOIN grants g ON g.grant_id = a.grant_id
   WHERE a.approval_id = NEW.approval_id
     AND (a.grant_id <> NEW.grant_id
       OR a.plan_hash <> NEW.plan_hash
       OR a.amount <> NEW.amount
       OR a.supplier_id <> NEW.supplier_id
       OR g.agent_identity <> NEW.agent_identity)
)
BEGIN
  SELECT RAISE(ABORT, 'INVALID_ARGUMENT:凭证与审批或绑定身份不一致');
END;

-- 已消费凭证不能被撤销（契约 B3：返回 INVALID_STATE）。
CREATE TRIGGER trg_permit_revoke_guard
BEFORE UPDATE OF status ON permits
FOR EACH ROW
WHEN NEW.status = 'Revoked' AND OLD.status = 'Consumed'
BEGIN
  SELECT RAISE(ABORT, 'INVALID_STATE:已消费凭证不可撤销');
END;
