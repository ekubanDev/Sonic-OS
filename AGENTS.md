# SONIC OS — AI Development Instructions

## Project Overview

SONIC OS is a hybrid autonomous music and entertainment ecosystem that creates original music and music videos, distributes approved content, and generates revenue through streaming, licensing, subscriptions, and commercial production.

## Technology Stack

- Backend: Node.js, NestJS, TypeScript
- Frontend: React, TypeScript, React-Bootstrap
- Database: PostgreSQL
- Cache: Redis
- Storage: S3-compatible object storage
- Agent orchestration: Hermes agents
- Workflow engine: Temporal
- Infrastructure: Docker

## Architecture Rules

1. Use a modular monolith architecture initially.
2. Follow domain-driven modular boundaries.
3. Use strict TypeScript typing.
4. Implement tenant-aware data access and RBAC.
5. Validate API requests and responses.
6. Use secure JWT authentication and refresh-token rotation.
7. Implement structured logging and error handling.
8. Write unit, integration, and security tests.
9. Document technical decisions and implementation trade-offs.
10. Preserve backward compatibility unless changes are explicitly approved.

## AI Agent Architecture

The Hermes Overseer coordinates specialist agents for:

- Market intelligence
- Music composition
- Audio production
- Video production
- Rights verification
- Distribution
- Marketing
- Licensing
- Revenue management

All agent actions must follow explicit permissions, budgets, and approval policies.

## Current Development Phase

Module 01.2 — Authentication, Multi-Tenancy and RBAC.

Implement incrementally, test each module, and document all database migrations and API contracts.

## Security Requirements

- Never hardcode credentials.
- Enforce tenant isolation.
- Apply least-privilege authorization.
- Protect sensitive financial and intellectual-property records.
- Require authorization before irreversible publishing or financial actions.

## Development Workflow

Before implementing a module:

1. Inspect the existing project structure.
2. Identify reusable components and dependencies.
3. Present an implementation plan.
4. Implement the smallest complete working increment.
5. Run tests and resolve failures.
6. Document changes and remaining tasks.
