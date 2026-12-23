# ChainPermit 身份映射（真实值）

生成时间：2026-12-23T01:08:53.385Z
来源：chaincode cpnetcheck WhoAmI (ClientIdentity.getID)

| alias | MSP | cp.role | cp.supplierId | canonicalIdentity |
|---|---|---|---|---|
| orgp-supervisor | OrgPMSP | supervisor | - | `x509::/O=OrgP/OU=client/CN=orgp-supervisor::/C=US/ST=North Carolina/O=Hyperledger/OU=Fabric/CN=ca.orgp.example.com` |
| orgp-agent-01 | OrgPMSP | agent | - | `x509::/O=OrgP/OU=client/CN=orgp-agent-01::/C=US/ST=North Carolina/O=Hyperledger/OU=Fabric/CN=ca.orgp.example.com` |
| orgs-supplier-01 | OrgSMSP | supplier | supplier_01 | `x509::/O=OrgS/OU=client/CN=orgs-supplier-01::/C=US/ST=North Carolina/O=Hyperledger/OU=Fabric/CN=ca.orgs.example.com` |
| orgs-supplier-02 | OrgSMSP | supplier | supplier_02 | `x509::/O=OrgS/OU=client/CN=orgs-supplier-02::/C=US/ST=North Carolina/O=Hyperledger/OU=Fabric/CN=ca.orgs.example.com` |
| orgs-supplier-03 | OrgSMSP | supplier | supplier_03 | `x509::/O=OrgS/OU=client/CN=orgs-supplier-03::/C=US/ST=North Carolina/O=Hyperledger/OU=Fabric/CN=ca.orgs.example.com` |
| orga-auditor | OrgAMSP | auditor | - | `x509::/O=OrgA/OU=client/CN=orga-auditor::/C=US/ST=North Carolina/O=Hyperledger/OU=Fabric/CN=ca.orga.example.com` |

说明：
- canonicalIdentity 是链码侧 `ClientIdentity.getID()` 的输出，不是 alias；Grant.agentIdentity 必须使用该值。
- 证书与私钥位于 `network/organizations/`（不入库）；证书路径见 `identity-map.json`。
- 重新执行登记脚本会重新生成密钥与证书，但 DN 固定，canonicalIdentity 不变。
