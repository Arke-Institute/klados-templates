#!/usr/bin/env npx tsx
/**
 * E2E Test: Stamp Worker
 *
 * Tests the stamp worker end-to-end:
 * 1. Creates a test entity
 * 2. Creates a job collection
 * 3. Invokes the stamp klados (preview + confirm)
 * 4. Waits for processing
 * 5. Verifies the stamp was applied
 * 6. Cleans up (optional)
 *
 * Usage:
 *   ARKE_USER_KEY=uk_... STAMP_KLADOS_ID=... npx tsx e2e-stamp.ts
 *
 * Environment variables:
 *   ARKE_USER_KEY     - Your Arke user API key (required)
 *   STAMP_KLADOS_ID   - The stamp klados entity ID (required)
 *   ARKE_API_BASE     - API base URL (default: https://arke-v1.arke.institute)
 *   ARKE_NETWORK      - Network to use (default: test)
 *   CLEANUP           - Set to "true" to delete test entities after (default: false)
 */

import {
  ARKE_API_BASE,
  ARKE_USER_KEY,
  NETWORK,
  createEntity,
  getEntity,
  deleteEntity,
  createCollection,
  invokeKlados,
  sleep,
  log,
} from './utils';

// =============================================================================
// Configuration
// =============================================================================

const STAMP_KLADOS_ID = process.env.STAMP_KLADOS_ID;
const CLEANUP = process.env.CLEANUP === 'true';
const MAX_WAIT_MS = 30000; // 30 seconds max wait
const POLL_INTERVAL_MS = 2000; // 2 seconds between polls

// =============================================================================
// Main Test
// =============================================================================

async function main() {
  console.log('\n========================================');
  console.log('  E2E Test: Stamp Worker');
  console.log('========================================\n');

  // Validate environment
  if (!ARKE_USER_KEY) {
    console.error('❌ Error: ARKE_USER_KEY is required');
    console.error('   Set your Arke user API key (uk_...)');
    process.exit(1);
  }

  if (!STAMP_KLADOS_ID) {
    console.error('❌ Error: STAMP_KLADOS_ID is required');
    console.error('   Set the klados entity ID from registration');
    process.exit(1);
  }

  log(`Configuration:`, {
    api_base: ARKE_API_BASE,
    network: NETWORK,
    klados_id: STAMP_KLADOS_ID,
    cleanup: CLEANUP,
  });
  console.log('');

  let testEntityId: string | null = null;
  let targetCollectionId: string | null = null;
  let jobCollectionId: string | null = null;

  try {
    // =========================================================================
    // Step 1: Create target collection (where the test entity will live)
    // =========================================================================
    log('Step 1: Creating target collection...');

    const targetCollection = await createCollection(
      `Stamp Target ${Date.now()}`,
      'Target collection containing entity to be stamped'
    );

    targetCollectionId = targetCollection.id;
    log(`  ✓ Created target collection: ${targetCollectionId}`);
    console.log('');

    // =========================================================================
    // Step 2: Create test entity inside the target collection
    // =========================================================================
    log('Step 2: Creating test entity in target collection...');

    const testEntity = await createEntity('test_entity', {
      title: 'Test Entity for Stamp Worker',
      description: 'This entity will be stamped by the stamp worker',
      created_at: new Date().toISOString(),
    }, targetCollectionId);

    testEntityId = testEntity.id;
    log(`  ✓ Created test entity: ${testEntityId}`);
    console.log('');

    // =========================================================================
    // Step 3: Create job collection (for logs/output)
    // =========================================================================
    log('Step 3: Creating job collection...');

    const jobCollection = await createCollection(
      `Stamp Test Job ${Date.now()}`,
      'Job collection for stamp worker E2E test'
    );

    jobCollectionId = jobCollection.id;
    log(`  ✓ Created job collection: ${jobCollectionId}`);
    console.log('');

    // =========================================================================
    // Step 4: Preview invocation
    // =========================================================================
    log('Step 4: Previewing klados invocation...');

    const preview = await invokeKlados({
      kladosId: STAMP_KLADOS_ID,
      targetCollection: targetCollectionId,
      targetEntity: testEntityId,  // Specific entity to stamp
      jobCollection: jobCollectionId,
      confirm: false,  // Preview mode
    });

    log(`  ✓ Preview result:`, preview);
    console.log('');

    // =========================================================================
    // Step 5: Confirm invocation
    // =========================================================================
    log('Step 5: Invoking klados (confirm)...');

    const result = await invokeKlados({
      kladosId: STAMP_KLADOS_ID,
      targetCollection: targetCollectionId,
      targetEntity: testEntityId,  // Specific entity to stamp
      jobCollection: jobCollectionId,
      confirm: true,  // Execute
    });

    if (result.status !== 'started') {
      throw new Error(`Klados rejected job: ${result.error ?? result.message}`);
    }

    log(`  ✓ Job started: ${result.job_id}`);
    console.log('');

    // =========================================================================
    // Step 6: Wait for processing and verify
    // =========================================================================
    log('Step 6: Waiting for stamp to be applied...');

    let stamped = false;
    const startTime = Date.now();

    while (!stamped && Date.now() - startTime < MAX_WAIT_MS) {
      await sleep(POLL_INTERVAL_MS);

      const entity = await getEntity(testEntityId);

      if (entity.properties.stamp_message === 'This worker was here!') {
        stamped = true;
        log(`  ✓ Entity stamped!`);
        log(`    stamped_at: ${entity.properties.stamped_at}`);
        log(`    stamped_by: ${entity.properties.stamped_by}`);
        log(`    message: ${entity.properties.stamp_message}`);
      } else {
        const elapsed = Math.round((Date.now() - startTime) / 1000);
        log(`  ... waiting (${elapsed}s elapsed)`);
      }
    }

    console.log('');

    if (!stamped) {
      // Get final state for debugging
      const finalEntity = await getEntity(testEntityId);
      console.error('❌ FAILURE: Entity was not stamped within timeout');
      console.error('   Final properties:', JSON.stringify(finalEntity.properties, null, 2));
      process.exit(1);
    }

    // =========================================================================
    // Success!
    // =========================================================================
    console.log('========================================');
    console.log('  ✅ E2E TEST PASSED');
    console.log('========================================');
    console.log('');
    console.log(`Test Entity: ${testEntityId}`);
    console.log(`Job Collection: ${jobCollectionId}`);
    console.log(`Job ID: ${result.job_id}`);
    console.log('');

  } catch (error) {
    console.error('');
    console.error('========================================');
    console.error('  ❌ E2E TEST FAILED');
    console.error('========================================');
    console.error('');
    console.error('Error:', error instanceof Error ? error.message : error);
    process.exit(1);

  } finally {
    // =========================================================================
    // Cleanup (if enabled)
    // =========================================================================
    if (CLEANUP) {
      console.log('');
      log('Cleanup: Deleting test entities...');

      if (testEntityId) {
        try {
          await deleteEntity(testEntityId);
          log(`  ✓ Deleted test entity: ${testEntityId}`);
        } catch (e) {
          log(`  ⚠ Failed to delete test entity: ${e}`);
        }
      }

      if (targetCollectionId) {
        try {
          await deleteEntity(targetCollectionId);
          log(`  ✓ Deleted target collection: ${targetCollectionId}`);
        } catch (e) {
          log(`  ⚠ Failed to delete target collection: ${e}`);
        }
      }

      if (jobCollectionId) {
        try {
          await deleteEntity(jobCollectionId);
          log(`  ✓ Deleted job collection: ${jobCollectionId}`);
        } catch (e) {
          log(`  ⚠ Failed to delete job collection: ${e}`);
        }
      }
    } else {
      console.log('');
      console.log('Note: Test entities were not cleaned up.');
      console.log('Set CLEANUP=true to delete them, or delete manually:');
      if (testEntityId) console.log(`  - Entity: ${testEntityId}`);
      if (targetCollectionId) console.log(`  - Target Collection: ${targetCollectionId}`);
      if (jobCollectionId) console.log(`  - Job Collection: ${jobCollectionId}`);
    }
  }
}

main();
