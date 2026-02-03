/**
 * Stamp Job Processing Logic
 *
 * Stamps the target entity with a "this worker was here!" message.
 * Uses the SDK's withCasRetry for safe concurrent updates.
 */

import type { KladosJob } from '@arke-institute/rhiza';
import { withCasRetry } from '@arke-institute/sdk';
import type { TargetProperties, StampProperties } from './types';

/**
 * Process the stamp job
 *
 * 1. Fetches the target entity
 * 2. Updates it with stamp properties using CAS retry
 * 3. Returns the updated entity ID as output
 */
export async function processJob(job: KladosJob): Promise<string[]> {
  job.log.info('Stamp worker starting', {
    target: job.request.target,
    isWorkflow: job.isWorkflow,
  });

  // Fetch the target entity to get its current properties
  const target = await job.fetchTarget<TargetProperties>();
  job.log.info('Fetched target entity', {
    id: target.id,
    type: target.type,
    title: target.properties.title,
  });

  // Prepare stamp properties
  const stampProps: StampProperties = {
    stamped_at: new Date().toISOString(),
    stamped_by: job.config.agentId,
    stamp_message: 'This worker was here!',
  };

  // Update entity with CAS retry
  const { attempts } = await withCasRetry(
    {
      getTip: async () => {
        const { data, error } = await job.client.api.GET('/entities/{id}/tip', {
          params: { path: { id: target.id } },
        });
        if (error || !data) {
          throw new Error(`Failed to get entity tip: ${JSON.stringify(error)}`);
        }
        return data.cid;
      },
      update: async (tip: string) => {
        // Get fresh entity state (properties may have changed)
        const { data: freshEntity, error: getError } = await job.client.api.GET('/entities/{id}', {
          params: { path: { id: target.id } },
        });

        if (getError || !freshEntity) {
          throw new Error(`Failed to get entity: ${JSON.stringify(getError)}`);
        }

        // Merge stamp properties with existing properties
        const updatedProperties = {
          ...(freshEntity.properties as Record<string, unknown>),
          ...stampProps,
        };

        // Apply update
        return job.client.api.PUT('/entities/{id}', {
          params: { path: { id: target.id } },
          body: {
            expect_tip: tip,
            properties: updatedProperties,
          },
        });
      },
    },
    {
      concurrency: 1, // Single entity update, low concurrency
      maxAttempts: 5,
      baseDelayMs: 100,
      maxDelayMs: 2000,
    }
  );

  job.log.success('Entity stamped!', {
    entity_id: target.id,
    stamped_at: stampProps.stamped_at,
    stamped_by: stampProps.stamped_by,
    cas_attempts: attempts,
  });

  // Return the stamped entity as output
  return [target.id];
}
