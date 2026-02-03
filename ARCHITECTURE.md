# Cloudflare Worker Architecture for Rhiza Integration

## Problem Statement

We need to design a scalable Cloudflare Worker template that integrates with the rhiza workflow protocol. Key challenges from previous implementations (structure-extraction-service):

1. **Orchestration overhead** - Current pattern: Worker → Lambda → Lambda runs for 10 min making 1000s of API calls. Expensive and inefficient.
2. **Lambda as orchestrator** - Lambda is doing wait-time work, not compute work. Only justified for true compute-bound tasks (PDF processing, image conversion).
3. **Scatter/gather complexity** - Gathering 2000+ results requires batching, memory management, potentially exceeding DO/Worker limits.
4. **Sub-request limit** - Workers have 1,000 sub-request limit per invocation.
5. **Memory constraints** - Need to handle large state spaces without hitting DO memory limits.

## Design Philosophy

### Principle 1: Push Orchestration to the Edges
Instead of one orchestrator making 1000 calls, have 1000 lightweight workers that each do one thing and hand off to the next. The rhiza protocol's scatter/gather pattern enables this naturally.

### Principle 2: Lambda for Compute Only
Lambda should only be used for operations that truly require:
- Large memory (PDF parsing needs to load whole document)
- Long CPU time (image conversion, ML inference)
- Binary processing that Workers can't do

**NOT for**: API orchestration, waiting for responses, coordinating work.

### Principle 3: Stateless by Default, DO Only When Required
Three tiers of worker complexity:

| Tier | Pattern | Use DO? | Use Case |
|------|---------|---------|----------|
| **Tier 0** | Fire-and-forget | No | Single API call, immediate return |
| **Tier 1** | KladosJob | No | Process → create output → handoff |
| **Tier 2** | DO with alarms | Yes | Batch scatter, batch gather, Lambda polling |

### Principle 4: Explicit Limits
Document and enforce hard limits at every layer:
- Max scatter size before batching
- Max gather accumulation before checkpointing
- Max sub-requests per alarm tick

---

## Proposed Architecture

### Worker Templates

#### Template 1: Lightweight KladosJob Worker (Tier 1)
For the 90% case - simple transformations.

```
┌─────────────────────────────────────────┐
│  fetch()                                │
│    ↓                                    │
│  KladosJob.accept(req, config)          │
│    ↓                                    │
│  ctx.waitUntil(job.run(async () => {    │
│    // Fetch target                      │
│    // Process (< 30s CPU)               │
│    // Create output entities            │
│    // Return output IDs → auto handoff  │
│  }));                                   │
│    ↓                                    │
│  return Response.json(job.acceptResponse)│
└─────────────────────────────────────────┘
```

**Characteristics:**
- No DO, no alarms, no state management
- Uses rhiza's interpretThen for handoffs
- 30 second CPU limit (Workers limit)
- ~1000 sub-requests max

**Good for:**
- OCR processing of single image
- Text extraction from one section
- Structure analysis of one chunk
- AI classification/tagging

#### Template 2: BatchScatter Worker (Tier 2 - DO)
For scattering N items where N > ~100.

```
┌─────────────────────────────────────────┐
│  DO: BatchScatterJob                    │
│                                         │
│  State:                                 │
│    - items: string[] (SQLite table)     │
│    - dispatched: number                 │
│    - batch_id: string                   │
│                                         │
│  Alarms:                                │
│    tick 1: dispatch items[0..99]        │
│    tick 2: dispatch items[100..199]     │
│    ...                                  │
│    tick N: all dispatched, done         │
└─────────────────────────────────────────┘
```

**Why DO is needed:**
- Can't dispatch 2000 workers in one invocation (sub-request limit)
- Need to track dispatch progress across alarm ticks
- Batch entity creation needs CAS-safe slot tracking

**Limits:**
- Max 100 dispatches per alarm tick
- Items stored in SQLite, not in-memory
- Batch entity created upfront with total slots

#### Template 3: BatchGather Worker (Tier 2 - DO)
For gathering results from N scattered workers.

```
┌─────────────────────────────────────────┐
│  DO: BatchGatherJob                     │
│                                         │
│  State:                                 │
│    - slots: SQLite table (index, result)│
│    - total: number                      │
│    - completed: number                  │
│                                         │
│  On slot completion:                    │
│    1. Write result to SQLite table      │
│    2. Increment completed               │
│    3. If completed == total:            │
│       - Query all results               │
│       - Handoff to next step            │
└─────────────────────────────────────────┘
```

**Key insight:** The batch entity's slots array is the coordination point. Each scattered worker completes its slot via CAS update. The last one triggers gather.

**Memory management:**
- Results stored in SQLite (2MB per row, 10GB total)
- Never hold full result set in memory during accumulation
- Stream/page results when creating final output

#### Template 4: LambdaInvoker Worker (Tier 2 - DO)
For invoking compute-bound Lambda and polling.

```
┌─────────────────────────────────────────┐
│  DO: LambdaInvokerJob                   │
│                                         │
│  Phases:                                │
│    1. start_lambda → POST /invoke       │
│    2. poll_lambda  → GET /status (loop) │
│    3. finalize     → create outputs     │
│                                         │
│  Uses async Lambda pattern:             │
│    - Lambda accepts, returns job_id     │
│    - DO polls every 3-5s via alarms     │
│    - Lambda stores progress in DynamoDB │
└─────────────────────────────────────────┘
```

**This is the only valid Lambda pattern.** Lambda does pure compute, returns immediately. Worker polls for completion.

---

## Scatter/Gather Limits Analysis

### The 1000 Sub-request Limit

A single Worker invocation can make ~1000 fetch() calls. This constrains:

| Operation | Items per tick | Why |
|-----------|---------------|-----|
| Scatter dispatch | 100 | Each dispatch = 1 fetch + safety margin |
| Gather completion | 1 | Only 1 slot completion per invocation |
| Batch create | 10 | Each batch = up to 100 entities, 1 fetch |
| Entity update | 50 | CAS updates, need headroom for retries |

### Memory Limits

| Resource | Limit | Mitigation |
|----------|-------|------------|
| Worker memory | 128MB | Stream large payloads, don't accumulate |
| DO SQL row | 2MB | Split large results across rows |
| DO SQL total | 10GB | Paginate queries, delete old data |
| DO state JSON | N/A | Use SQLite, not single JSON blob |

### Recommended Scatter Sizes

| Scatter count | Pattern |
|---------------|---------|
| 1-50 | Single invocation, no DO needed |
| 51-500 | DO with batched dispatch (5 alarm ticks) |
| 501-2000 | DO with batched dispatch (20 alarm ticks) |
| 2000+ | Hierarchical gather (auto-sharding) |

### Hierarchical Gather Pattern

For large gathers (2000+ items), we auto-shard:

```
Scatter: 5000 items
           │
           ▼
┌─────────────────────────────┐
│ Level 1: 5 gather groups    │
│ (1000 items each)           │
│                             │
│  Group 0: items 0-999       │
│  Group 1: items 1000-1999   │
│  Group 2: items 2000-2999   │
│  Group 3: items 3000-3999   │
│  Group 4: items 4000-4999   │
└─────────────┬───────────────┘
              │
              ▼
┌─────────────────────────────┐
│ Level 2: Final gather       │
│ (5 group results)           │
│                             │
│ Merge group summaries       │
│ Produce final output        │
└─────────────────────────────┘
```

**Implementation:**
- Scatter creates batch with `shard_size: 1000`
- Each scattered worker completes its slot
- When a shard (1000 items) completes, trigger shard-gather
- Shard-gather produces single summary entity
- When all shards complete, trigger final-gather
- Final-gather merges shard summaries

**Memory safety:**
- Never load > 1000 results into memory at once
- Each shard-gather produces bounded output
- Final gather handles N/1000 items (manageable)

### Distributed Gather (Scatter-the-Gather)

Even more distributed: instead of one gather DO handling all slots, **scatter the gather work itself**:

```
Scatter: 5000 items
           │
           ▼
     ┌─────┴─────┐
     │ 5000      │
     │ workers   │
     │ complete  │
     └─────┬─────┘
           │
           ▼
┌──────────────────────────────────────────────────────┐
│ SCATTER-GATHER (Meta-scatter)                         │
│                                                       │
│ Instead of one DO gathering 5000:                     │
│ Scatter 5 "gather workers" each handling 1000 slots   │
└──────────────────────────────────────────────────────┘
           │
     ┌─────┼─────┬─────┬─────┐
     ▼     ▼     ▼     ▼     ▼
  ┌─────┐┌─────┐┌─────┐┌─────┐┌─────┐
  │Gath ││Gath ││Gath ││Gath ││Gath │
  │0-999││1k-2k││2k-3k││3k-4k││4k-5k│
  └──┬──┘└──┬──┘└──┬──┘└──┬──┘└──┬──┘
     │      │      │      │      │
     └──────┴──────┼──────┴──────┘
                   ▼
            ┌───────────┐
            │ Final     │
            │ Merge     │
            │ (5 items) │
            └───────────┘
```

**How this works:**

1. **Original scatter creates batch** with `total: 5000, shard_size: 1000`
2. **Each worker completes its slot** normally (CAS update to batch entity)
3. **Batch entity tracks shard completion** via `shards[0].completed`, `shards[1].completed`, etc.
4. **When shard N completes**, triggers a **shard-gather worker** (not a DO!)
5. **Shard-gather worker** (lightweight KladosJob):
   - Fetches batch entity
   - Reads slots[N*1000..(N+1)*1000] results
   - Processes/aggregates them
   - Creates summary entity
   - Completes its "meta-slot" in the meta-batch
6. **Final gather** receives 5 summary entities, trivial to merge

**Key insight:** The shard-gather workers are **stateless KladosJob workers**, not DOs. They run when triggered, process a fixed shard, and hand off. No accumulation, no alarm loops.

**Batch entity schema:**
```typescript
interface ShardedBatch {
  total: number;           // 5000
  shard_size: number;      // 1000
  shard_count: number;     // 5

  // Per-slot tracking
  slots: Array<{
    index: number;
    status: 'pending' | 'complete' | 'error';
    output_ids?: string[];
  }>;

  // Per-shard aggregation
  shards: Array<{
    shard_index: number;
    completed: number;     // How many slots in this shard done
    status: 'pending' | 'complete' | 'error';
    summary_entity?: string;  // Result of shard-gather
  }>;

  // Meta-level tracking
  shards_complete: number; // How many shards fully done
}
```

**Triggering:**
- When `slots[i]` completes, check `shards[i / shard_size].completed++`
- When `shards[j].completed == shard_size`, invoke shard-gather-worker(j)
- When `shards_complete == shard_count`, invoke final-gather

**Why this is better:**
- No single DO holding 5000 slots in memory
- Shard-gather workers are ephemeral, no state management
- Parallelism: all 5 shard-gathers can run simultaneously once their shards complete
- Failure isolation: shard 2 failing doesn't block shards 0,1,3,4

---

## Reimagining Structure Extraction

Current architecture:
```
Worker → Lambda (runs 10 min, makes 1000s of API calls)
```

Proposed architecture:
```
                    ┌─────────────────────────────────────────┐
                    │  SCATTER (DO)                            │
                    │  Dispatch: 1 job per text chunk          │
                    └────────────────┬────────────────────────┘
                                     │
         ┌──────────┬───────────────┼───────────────┬──────────┐
         ▼          ▼               ▼               ▼          ▼
    ┌─────────┐┌─────────┐   ┌─────────┐   ┌─────────┐┌─────────┐
    │ Extract ││ Extract │...│ Extract │...│ Extract ││ Extract │
    │ Chunk 1 ││ Chunk 2 │   │ Chunk N │   │ Chunk M ││ Chunk K │
    └────┬────┘└────┬────┘   └────┬────┘   └────┬────┘└────┬────┘
         │          │             │             │          │
         └──────────┴─────────────┼─────────────┴──────────┘
                                  ▼
                    ┌─────────────────────────────────────────┐
                    │  GATHER (DO)                            │
                    │  Collect all chunk structures           │
                    │  Build canonical structure              │
                    │  Scatter entity creation                │
                    └────────────────┬────────────────────────┘
                                     │
         ┌──────────┬───────────────┼───────────────┬──────────┐
         ▼          ▼               ▼               ▼          ▼
    ┌─────────┐┌─────────┐   ┌─────────┐   ┌─────────┐┌─────────┐
    │ Create  ││ Create  │...│ Create  │...│ Create  ││ Create  │
    │ Entity 1││ Entity 2│   │ Entity N│   │ Entity M││ Entity K│
    └────┬────┘└────┬────┘   └────┬────┘   └────┬────┘└────┬────┘
         │          │             │             │          │
         └──────────┴─────────────┼─────────────┴──────────┘
                                  ▼
                    ┌─────────────────────────────────────────┐
                    │  FINAL GATHER                           │
                    │  Link all entities, report completion   │
                    └─────────────────────────────────────────┘
```

**Benefits:**
- Each "Extract Chunk" worker runs for ~10-30s, not 10 min
- AI API costs same, but no Lambda compute time
- Failures are isolated to individual chunks
- Easy retry of failed chunks
- Observable progress (N of M complete)

**The gather step:**
- Canonical structure building IS memory intensive
- But it's bounded: we're merging N structure snippets, not N raw documents
- If truly large, split into hierarchical gather (gather groups, then gather groups)

---

## File Structure for Templates

Templates as Cloudflare `wrangler generate` compatible repos:

```
github.com/arke-institute/klados-worker-template/
├── src/
│   ├── index.ts              # Hono router + fetch handler
│   ├── job.ts                # Main job processing
│   └── types.ts              # Type definitions
├── wrangler.jsonc
├── package.json
├── tsconfig.json
└── README.md

github.com/arke-institute/klados-do-template/
├── src/
│   ├── index.ts              # Hono router + DO bindings
│   ├── scatter-do.ts         # BatchScatter DO
│   ├── gather-do.ts          # BatchGather DO
│   ├── lambda-do.ts          # LambdaInvoker DO
│   ├── base-klados-do.ts     # Shared DO base class
│   └── types.ts
├── wrangler.jsonc
├── package.json
├── tsconfig.json
└── README.md
```

Usage:
```bash
wrangler generate my-klados-worker arke-institute/klados-worker-template
wrangler generate my-klados-do arke-institute/klados-do-template
```

---

## Implementation Plan

### Phase 1: Limits Documentation & Core Utilities
**Location:** `rhiza` package

1. Create `rhiza/docs/cloudflare-limits.md`:
   - Sub-request limits (1000/invocation)
   - Memory limits (128MB worker, 2MB/row DO SQL)
   - CPU time limits (30s worker, unlimited DO with alarms)
   - Recommended batch sizes per operation type

2. Add sharded batch utilities to rhiza:
   - `createShardedBatch(total, shardSize)` - creates batch entity with shard tracking
   - `completeSlotWithSharding(client, batchId, index, outputs)` - updates slot + shard counts
   - `isShardComplete(batch, shardIndex)` - check if shard ready for gather
   - Types: `ShardedBatchProperties`, `ShardStatus`

### Phase 2: Lightweight Worker Template
**Location:** `github.com/arke-institute/klados-worker-template`

1. Scaffold template repo with wrangler.jsonc
2. Core structure:
   - `src/index.ts` - Hono router, fetch handler
   - `src/job.ts` - Job processing logic using `KladosJob`
   - `src/types.ts` - Type definitions

3. Example worker: text-chunk-processor
   - Receives: chunk of text + extraction prompt
   - Processes: AI call to extract structure
   - Outputs: structure entity IDs
   - Hands off: via rhiza `gather` pattern

### Phase 3: Scatter-DO Template
**Location:** `github.com/arke-institute/klados-do-template`

1. `BatchScatterDO`:
   - Accepts list of items to scatter
   - Creates sharded batch entity upfront
   - Dispatches 100 items per alarm tick
   - Tracks dispatch progress in SQLite
   - No accumulation - fire-and-forget

2. Base class: `BaseKladosDO` (similar to agent-core's `BaseAgentDO`):
   - SQLite schema initialization
   - Alarm scheduling helpers
   - State management (get/save)
   - Rhiza-aware logging

### Phase 4: Shard-Gather Worker
**Location:** Part of `klados-worker-template` or separate template

1. Stateless worker triggered when shard completes:
   - Fetches batch entity
   - Reads slots for its shard (e.g., slots 1000-1999)
   - Aggregates/processes results
   - Creates summary entity
   - Updates `shards[N].summary_entity` on batch
   - Increments `shards_complete`
   - If last shard, triggers final-gather

2. Key: This is a **KladosJob worker**, not a DO. Ephemeral.

### Phase 5: Lambda Invoker DO (Extract from structure-extraction)
**Location:** `klados-do-template`

1. Extract `LambdaInvokerDO` pattern from structure-extraction-service
2. Generalize:
   - Configurable Lambda URL
   - Configurable poll interval
   - Standard async start/poll/finalize phases
3. Document when to use (compute-only Lambda operations)

### Phase 6: Validation & Benchmarks

1. **Unit tests:**
   - Sharded batch creation and slot completion
   - Shard completion detection
   - Edge cases (single item, exact shard boundaries)

2. **Integration test (local wrangler):**
   - Scatter 100 items → workers → shard-gather → final-gather
   - Verify all items processed, correct final output

3. **Load test (deployed):**
   - Scatter 2000 items, measure:
     - Wall-clock time start to finish
     - Sub-request usage per component
     - Memory usage in shard-gather workers
   - Document actual limits hit

### Phase 7: Structure Extraction Migration (Future)

1. Design new rhiza flow:
   ```
   prepare-chunks → scatter → extract-chunk → shard-gather →
   scatter → create-entity → shard-gather → finalize
   ```

2. Implement each step as lightweight worker or DO
3. Compare metrics: time, cost, reliability vs Lambda monolith
4. Document migration guide

---

## Decisions Made

1. **Hierarchical gather** - YES. For gathers > 2000 items, auto-shard into groups of 1000, gather each group, then gather the group results. Recursive until complete.

2. **Lambda role** - Lambda for compute only. PDF processing, image conversion, ML inference. Never for API orchestration. Workers handle all coordination.

3. **Template packaging** - Cloudflare template repos (`wrangler generate` compatible). Separate repos for lightweight worker and DO-based templates.

4. **Batch entity location** - Job collection (consistent with current pattern).

---

## Verification

### Immediate Verification (Phase 1-4)

1. **Unit tests** for sharded batch utilities:
   - `createShardedBatch(100, 25)` → 4 shards
   - `completeSlotWithSharding()` → correct shard count updates
   - Edge: 1 item, exact shard boundary, uneven last shard

2. **Integration test** (local wrangler dev):
   - Scatter 50 items → echo workers → shard-gather → final
   - Verify: all 50 processed, output contains all IDs

3. **Load test** (deployed to Cloudflare):
   - Scatter 500 items, shard size 100
   - Measure: total time, requests/second, any failures
   - Document: actual sub-request usage per component

### Long-term Validation (Phase 7)

4. **A/B comparison** on real workload:
   - Same document through Lambda monolith vs distributed workers
   - Metrics: wall time, Lambda cost, Worker cost, failure rate
   - Document cost/time tradeoffs

### Success Criteria

- [ ] Scatter 1000 items completes in < 5 minutes
- [ ] No OOM errors in any component
- [ ] Sub-request budget never exceeded
- [ ] Individual failures don't cascade
- [ ] Retry of failed shard works correctly
