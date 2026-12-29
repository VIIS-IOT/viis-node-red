"use strict";
/**
 * @fileoverview Schedule Sync Handler for VIIS Sync Schedule module
 * Handles synchronization of schedules and schedule plans between server and local database
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.ScheduleSyncHandler = void 0;
const apiService_1 = require("../services/apiService");
const logger_1 = require("../utils/logger");
const TabiotSchedulePlan_1 = require("../../../orm/entities/schedulePlan/TabiotSchedulePlan");
const TabiotSchedule_1 = require("../../../orm/entities/schedule/TabiotSchedule");
const helper_1 = require("../../../ultils/helper");
const syncStateService_1 = require("../services/syncStateService");
/**
 * Handler for synchronizing schedules and schedule plans
 */
class ScheduleSyncHandler {
    /**
     * Creates a new schedule sync handler
     * @param dbService - Database service for repository access
     * @param node - Node-RED node instance
     * @param accessToken - Device access token for authentication
     */
    constructor(dbService, node, accessToken) {
        this.planRepo = dbService.getSchedulePlanRepository();
        this.node = node;
        this.apiService = new apiService_1.ApiService(accessToken, node.context());
        this.syncStateService = new syncStateService_1.SyncStateService(node);
        // Initialize sync statistics
        this.resetSyncStats();
        logger_1.logger.info(node, 'ScheduleSyncHandler initialized');
    }
    /**
     * Resets sync statistics to zero
     */
    resetSyncStats() {
        this.syncStats = {
            plansCreated: 0,
            plansUpdated: 0,
            schedulesCreated: 0,
            schedulesUpdated: 0,
            totalPlans: 0,
            totalSchedules: 0,
        };
    }
    /**
     * Synchronizes all schedule plans and schedules
     * @returns Promise that resolves to the sync result
     */
    async syncAll() {
        // Reset sync statistics
        this.resetSyncStats();
        // Record sync start
        const startTimestamp = this.syncStateService.startSync();
        try {
            logger_1.logger.info(this.node, 'Starting synchronization of all schedule plans and schedules');
            // Fetch all schedule plans and schedules from server
            const serverResponse = await this.apiService.getAllSchedulePlans();
            const serverPlans = serverResponse.result.data;
            this.syncStats.totalPlans = serverPlans.length;
            logger_1.logger.info(this.node, `Received ${serverPlans.length} schedule plans from server`);
            // Process each schedule plan
            for (const serverPlan of serverPlans) {
                await this.syncSchedulePlan(serverPlan);
            }
            // Create sync result
            const result = Object.assign(Object.assign({ success: true }, this.syncStats), { timestamp: Date.now() });
            // Record successful sync
            this.syncStateService.recordSyncResult(result);
            logger_1.logger.info(this.node, `Synchronization completed successfully: Created ${this.syncStats.plansCreated} plans, ` +
                `updated ${this.syncStats.plansUpdated} plans, created ${this.syncStats.schedulesCreated} schedules, ` +
                `updated ${this.syncStats.schedulesUpdated} schedules`);
            return result;
        }
        catch (error) {
            const errorMessage = error instanceof Error ? error.message : 'Unknown error';
            logger_1.logger.error(this.node, `Synchronization failed: ${errorMessage}`);
            // Record failed sync
            const result = Object.assign(Object.assign({ success: false, errorMessage }, this.syncStats), { timestamp: Date.now() });
            this.syncStateService.recordSyncResult(result);
            return result;
        }
    }
    /**
     * Gets the current sync state information
     * @returns Status message describing the current sync state
     */
    getStatusMessage() {
        return this.syncStateService.getStatusMessage();
    }
    /**
     * Checks if a sync is currently in progress
     * @returns True if sync is in progress, false otherwise
     */
    isSyncInProgress() {
        return this.syncStateService.isSyncInProgress();
    }
    /**
     * Synchronizes a single schedule plan and its schedules
     * @param serverPlan - Schedule plan data from server
     * @returns Promise that resolves when synchronization is complete
     */
    async syncSchedulePlan(serverPlan) {
        try {
            logger_1.logger.info(this.node, `Syncing schedule plan: ${serverPlan.name} (${serverPlan.label})`);
            // Check if plan exists locally
            const rows = serverPlan.schedules;
            if (Array.isArray(rows)) {
                const ids = new Set(rows.map(row => row === null || row === void 0 ? void 0 : row.id));
                if (ids.size !== rows.length || rows.some(row => typeof (row === null || row === void 0 ? void 0 : row.id) !== 'string' || !row.id.trim() || row.id !== row.id.trim())) {
                    logger_1.logger.warn(this.node, 'Skipping plan with invalid or duplicate schedule IDs: ' + serverPlan.name);
                    return;
                }
            }
            // A reader must see the old or the new plan, never a partial update.
            await this.planRepo.manager.transaction(async (manager) => {
                const plans = manager.getRepository(TabiotSchedulePlan_1.TabiotSchedulePlan);
                const schedules = manager.getRepository(TabiotSchedule_1.TabiotSchedule);
                const localPlan = await plans.findOneBy({ name: serverPlan.name });
                if (!localPlan) {
                    await this.createSchedulePlan(serverPlan, plans);
                }
                else {
                    await this.updateSchedulePlanIfNeeded(localPlan, serverPlan, plans);
                }
                await this.syncSchedulesForPlan(serverPlan, schedules);
            });
            logger_1.logger.info(this.node, `Completed sync for schedule plan: ${serverPlan.name}`);
        }
        catch (error) {
            const errorMessage = error instanceof Error ? error.message : 'Unknown error';
            logger_1.logger.error(this.node, `Failed to sync schedule plan ${serverPlan.name}: ${errorMessage}`);
            throw error;
        }
    }
    /**
     * Creates a new schedule plan in the local database
     * @param serverPlan - Schedule plan data from server
     * @returns Promise that resolves when the plan is created
     */
    async createSchedulePlan(serverPlan, plans) {
        try {
            logger_1.logger.info(this.node, `Creating new schedule plan: ${serverPlan.name}`);
            // Create a new TabiotSchedulePlan entity
            const newPlan = new TabiotSchedulePlan_1.TabiotSchedulePlan();
            newPlan.name = serverPlan.name;
            newPlan.label = serverPlan.label;
            newPlan.creation = new Date(serverPlan.creation);
            newPlan.modified = new Date(serverPlan.modified);
            newPlan.schedule_count = serverPlan.schedule_count;
            newPlan.status = serverPlan.status || 'active'; // Default to 'active' if null/empty
            newPlan.is_deleted = serverPlan.is_deleted;
            newPlan.enable = serverPlan.enable;
            // Skip customer_id as it's not in the entity
            newPlan.is_synced = 1; // Mark as synced since it came from server
            newPlan.is_from_local = 0; // Not from local
            newPlan.device_id = serverPlan.device_id;
            newPlan.start_date = serverPlan.start_date || null;
            newPlan.end_date = serverPlan.end_date || null;
            await plans.save(newPlan);
            this.syncStats.plansCreated++;
            logger_1.logger.info(this.node, `Created schedule plan: ${serverPlan.name}`);
        }
        catch (error) {
            const errorMessage = error instanceof Error ? error.message : 'Unknown error';
            logger_1.logger.error(this.node, `Failed to create schedule plan ${serverPlan.name}: ${errorMessage}`);
            throw error;
        }
    }
    /**
     * Updates a local schedule plan if the server version is newer
     * @param localPlan - Local schedule plan entity
     * @param serverPlan - Schedule plan data from server
     * @returns Promise that resolves when the plan is updated (if needed)
     */
    async updateSchedulePlanIfNeeded(localPlan, serverPlan, plans) {
        try {
            const serverModified = new Date(serverPlan.modified);
            const localModified = localPlan.modified;
            // Skip update if local is newer or same as server
            if (localPlan.is_from_local === 1 && localModified >= serverModified) {
                logger_1.logger.info(this.node, `Local plan ${localPlan.name} is newer or same as server, skipping update`);
                return;
            }
            logger_1.logger.info(this.node, `Updating schedule plan: ${serverPlan.name}`);
            // Update local plan with server data
            Object.assign(localPlan, {
                label: serverPlan.label,
                modified: serverModified,
                schedule_count: serverPlan.schedule_count,
                status: serverPlan.status || 'active', // Default to 'active' if null/empty
                is_deleted: serverPlan.is_deleted,
                enable: serverPlan.enable,
                is_synced: 1, // Mark as synced
                start_date: serverPlan.start_date ? new Date(serverPlan.start_date) : null,
                end_date: serverPlan.end_date ? new Date(serverPlan.end_date) : null
            });
            await plans.save(localPlan);
            this.syncStats.plansUpdated++;
            logger_1.logger.info(this.node, `Updated schedule plan: ${serverPlan.name}`);
        }
        catch (error) {
            const errorMessage = error instanceof Error ? error.message : 'Unknown error';
            logger_1.logger.error(this.node, `Failed to update schedule plan ${serverPlan.name}: ${errorMessage}`);
            throw error;
        }
    }
    /**
     * Synchronizes schedules for a specific plan
     * @param serverPlan - Schedule plan data from server
     * @returns Promise that resolves when all schedules are synchronized
     */
    async syncSchedulesForPlan(serverPlan, repo) {
        try {
            const { schedules } = serverPlan;
            if (!schedules || !Array.isArray(schedules)) {
                logger_1.logger.warn(this.node, `No schedules found for plan ${serverPlan.name}`);
                return;
            }
            logger_1.logger.info(this.node, `Syncing ${schedules.length} schedules for plan ${serverPlan.name}`);
            // VIIS also sends 0 as an unspecified count for populated plans.
            // Never infer removals from an inconsistent snapshot.
            const count = Number(serverPlan.schedule_count);
            if (Number.isSafeInteger(count) && (count === schedules.length ||
                (count === 0 && schedules.length > 0))) {
                await this.detectDeletedSchedules(schedules, serverPlan.name, repo);
            }
            else {
                logger_1.logger.warn(this.node, 'Skipping inferred deletions for incomplete plan ' + serverPlan.name);
            }
            for (const serverSchedule of schedules) {
                await this.syncSchedule(serverSchedule, serverPlan.name, repo);
            }
            logger_1.logger.info(this.node, `Completed syncing schedules for plan ${serverPlan.name}`);
        }
        catch (error) {
            const errorMessage = error instanceof Error ? error.message : 'Unknown error';
            logger_1.logger.error(this.node, `Failed to sync schedules for plan ${serverPlan.name}: ${errorMessage}`);
            throw error;
        }
    }
    /**
     * Synchronizes a single schedule
     * @param serverSchedule - Schedule data from server
     * @param planName - Parent schedule plan name
     * @returns Promise that resolves when the schedule is synchronized
     */
    async syncSchedule(serverSchedule, planName, repo) {
        try {
            logger_1.logger.info(this.node, `Syncing schedule: ${serverSchedule.name}`);
            // Check if schedule exists locally
            const localSchedule = await repo.findOne({
                where: { name: serverSchedule.id },
                lock: { mode: 'pessimistic_write' }
            });
            if (!localSchedule) {
                // Schedule doesn't exist locally, create it
                await this.createSchedule(serverSchedule, planName, repo);
            }
            else {
                // Schedule exists locally, check if it needs updating
                await this.updateScheduleIfNeeded(localSchedule, serverSchedule, repo);
            }
            logger_1.logger.info(this.node, `Completed sync for schedule: ${serverSchedule.name}`);
        }
        catch (error) {
            const errorMessage = error instanceof Error ? error.message : 'Unknown error';
            logger_1.logger.error(this.node, `Failed to sync schedule ${serverSchedule.name}: ${errorMessage}`);
            throw error;
        }
    }
    /**
     * Creates a new schedule in the local database
     * @param serverSchedule - Schedule data from server
     * @param planName - Parent schedule plan name
     * @returns Promise that resolves when the schedule is created
     */
    async createSchedule(serverSchedule, planName, repo) {
        try {
            logger_1.logger.info(this.node, `Creating new schedule: ${serverSchedule.name}`);
            // Create a new TabiotSchedule entity
            const newSchedule = new TabiotSchedule_1.TabiotSchedule();
            newSchedule.name = serverSchedule.id;
            newSchedule.label = serverSchedule.name;
            newSchedule.device_id = serverSchedule.device_id;
            newSchedule.status = serverSchedule.status || 'finished'; // Default to 'finished' if null/empty
            newSchedule.action = typeof serverSchedule.action === 'object'
                ? JSON.stringify(serverSchedule.action)
                : serverSchedule.action;
            newSchedule.enable = serverSchedule.enable ? 1 : 0;
            newSchedule.set_time = serverSchedule.set_time;
            newSchedule.start_time = serverSchedule.start_time;
            newSchedule.end_time = serverSchedule.end_time;
            newSchedule.start_date = serverSchedule.start_date || null;
            newSchedule.end_date = serverSchedule.end_date || null;
            newSchedule.type = (serverSchedule.type || '');
            newSchedule.interval = serverSchedule.interval;
            newSchedule.is_synced = 1; // Mark as synced since it came from server
            newSchedule.is_from_local = 0; // Not from local
            newSchedule.is_deleted = serverSchedule.is_deleted;
            newSchedule.schedule_plan_id = planName;
            newSchedule.creation = (0, helper_1.adjustToUTC7)(new Date());
            newSchedule.modified = (0, helper_1.adjustToUTC7)(new Date());
            await repo.save(newSchedule);
            this.syncStats.schedulesCreated++;
            this.syncStats.totalSchedules++;
            logger_1.logger.info(this.node, `Created schedule: ${serverSchedule.name}`);
        }
        catch (error) {
            const errorMessage = error instanceof Error ? error.message : 'Unknown error';
            logger_1.logger.error(this.node, `Failed to create schedule ${serverSchedule.name}: ${errorMessage}`);
            throw error;
        }
    }
    /**
     * Updates a local schedule if the server version is newer
     * @param localSchedule - Local schedule entity
     * @param serverSchedule - Schedule data from server
     * @returns Promise that resolves when the schedule is updated (if needed)
     */
    async updateScheduleIfNeeded(localSchedule, serverSchedule, repo) {
        var _a;
        try {
            // If local was created locally and is not deleted, only update if server version is newer
            if (localSchedule.is_from_local === 1 && localSchedule.is_deleted === 0) {
                const serverModified = new Date(serverSchedule.modified || Date.now());
                const localModified = localSchedule.modified;
                if (localModified && serverModified && localModified >= serverModified) {
                    logger_1.logger.info(this.node, `Local schedule ${localSchedule.name} is newer than server, skipping update`);
                    this.syncStats.totalSchedules++; // Still count as processed
                    return;
                }
            }
            logger_1.logger.info(this.node, `Updating schedule: ${serverSchedule.name}`);
            // Server telemetry may lag the local executor. An active run must
            // not be restarted by a stale "finished" status in a sync response.
            const active = (this.node.context().global.get('activeModbusCommands') || {});
            const keepRunning = localSchedule.status === 'running' && ((_a = active[localSchedule.name]) === null || _a === void 0 ? void 0 : _a.length) > 0 &&
                serverSchedule.enable && !serverSchedule.is_deleted && serverSchedule.status === 'finished';
            // Update local schedule with server data
            Object.assign(localSchedule, {
                label: serverSchedule.name,
                modified: serverSchedule.modified || localSchedule.modified,
                status: keepRunning ? 'running' : serverSchedule.status || 'finished', // Default to 'finished' if null/empty
                action: typeof serverSchedule.action === 'object'
                    ? JSON.stringify(serverSchedule.action)
                    : serverSchedule.action,
                enable: serverSchedule.enable ? 1 : 0,
                set_time: serverSchedule.set_time,
                start_time: serverSchedule.start_time,
                end_time: serverSchedule.end_time,
                start_date: serverSchedule.start_date ? new Date(serverSchedule.start_date) : null,
                end_date: serverSchedule.end_date ? new Date(serverSchedule.end_date) : null,
                type: (serverSchedule.type || ''), // Ensure empty string instead of null
                interval: serverSchedule.interval,
                is_synced: 1, // Mark as synced
                is_deleted: serverSchedule.is_deleted,
            });
            await repo.save(localSchedule);
            this.syncStats.schedulesUpdated++;
            this.syncStats.totalSchedules++;
            logger_1.logger.info(this.node, `Updated schedule: ${serverSchedule.name}`);
        }
        catch (error) {
            const errorMessage = error instanceof Error ? error.message : 'Unknown error';
            logger_1.logger.error(this.node, `Failed to update schedule ${serverSchedule.name}: ${errorMessage}`);
            throw error;
        }
    }
    /**
     * Detects schedules that exist locally but are not present in server data
     * Marks these schedules as deleted in the local database
     *
     * @param serverSchedules - Array of schedules from the server
     * @param planName - Schedule plan name
     * @returns Promise that resolves when deleted schedules are processed
     */
    async detectDeletedSchedules(serverSchedules, planName, repo) {
        try {
            logger_1.logger.info(this.node, `Checking for deleted schedules in plan ${planName}`);
            // Get all active schedules for this plan from local DB
            const localSchedules = await repo.find({
                where: {
                    schedule_plan_id: planName,
                    is_deleted: 0
                }
            });
            if (!localSchedules || localSchedules.length === 0) {
                logger_1.logger.info(this.node, `No local schedules found for plan ${planName}`);
                return;
            }
            // Local name stores server id. Display names can change or repeat.
            const serverIds = new Set(serverSchedules.map(schedule => schedule.id));
            const deletedSchedules = localSchedules.filter(localSchedule => !(localSchedule.is_from_local === 1 && localSchedule.is_synced !== 1) &&
                !serverIds.has(localSchedule.name));
            if (deletedSchedules.length === 0) {
                logger_1.logger.info(this.node, `No deleted schedules found for plan ${planName}`);
                return;
            }
            logger_1.logger.info(this.node, `Found ${deletedSchedules.length} deleted schedules for plan ${planName}`);
            // Mark each missing schedule as deleted
            for (const deletedSchedule of deletedSchedules) {
                logger_1.logger.info(this.node, `Marking schedule ${deletedSchedule.name} as deleted`);
                deletedSchedule.is_deleted = 1;
                deletedSchedule.modified = (0, helper_1.adjustToUTC7)(new Date());
                await repo.save(deletedSchedule);
                this.syncStats.schedulesUpdated++;
                this.syncStats.totalSchedules++;
            }
            logger_1.logger.info(this.node, `Processed ${deletedSchedules.length} deleted schedules for plan ${planName}`);
        }
        catch (error) {
            const errorMessage = error instanceof Error ? error.message : 'Unknown error';
            logger_1.logger.error(this.node, `Failed to detect deleted schedules for plan ${planName}: ${errorMessage}`);
            throw error;
        }
    }
}
exports.ScheduleSyncHandler = ScheduleSyncHandler;
