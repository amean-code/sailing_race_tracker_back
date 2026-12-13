import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, In } from 'typeorm';
import { Race } from '../entities/race.entity';
import { Leg } from '../entities/leg.entity';
import { Course } from '../entities/course.entity';
import { User } from '../entities/user.entity';
import { RaceApplication } from '../entities/race-application.entity';
import { RaceResult } from '../entities/race-result.entity';
import { CheckpointPass } from '../entities/checkpoint-pass.entity';
import { TrackPoint } from '../entities/track-point.entity';
import { Boat } from '../entities/boat.entity';
import { TrophyGroup } from '../entities/trophy-group.entity';
import {
  RaceStatusEnum,
  NotificationEventEnum,
  CourseStatusEnum,
  UserRoleEnum,
  ApplicationStatusEnum,
  RaceResultStatusEnum,
} from '../common/constants';
import { SessionUser } from '../common/decorators';
import {
  computeRegistrationState,
  serializeRace,
  RaceLike,
} from '../common/utils/serialize-race';
import {
  CreateRaceDto,
  RaceApplicationDto,
  UpdateRaceDto,
  RaceActionDto,
  GroupStartConfigDto,
  GroupStartActionDto,
} from './dto/race.dto';
import { RecordCheckpointPassDto } from './dto/checkpoint-pass.dto';
import { ReviewRaceResultDto } from './dto/review-race-result.dto';
import { NotificationsService } from '../notifications/notifications.service';
import { MailService } from '../notifications/mail.service';
import {
  allCheckpointsPassed,
  buildMissedCheckpoints,
  CHECKPOINT_PASS_SOURCE_COMMITTEE,
  CHECKPOINT_PASS_SOURCE_GPS,
  deriveResultStatus,
  firstUnpassedIndex,
  formatCheckpointExportCells,
  formatExportStatusLabel,
  formatMissedCheckpointReason,
  missedCheckpointIndexes,
  passedIndexSet,
} from '../common/checkpoint-progress';

import { EventEmitter2 } from '@nestjs/event-emitter';
import ExcelJS from 'exceljs';
import { resolveApplicationBoatIdentity } from '../common/utils/boat-identity';
import {
  earliestGroupScheduledStart,
  patchGroupEntry,
  readGroupMode,
  RaceGroupMode,
  RaceGroupModeEntry,
  resolveCourseIdForGroup,
  resolveStartedAtForGroup,
  writeGroupMode,
} from '../common/utils/race-group-mode';
import {
  effectiveGroupId,
  overlayRaceGroups,
  readGroupOverrides,
} from '../common/utils/race-group-overrides';
import { countedApplicationWhere } from '../common/utils/active-applications';

export type RaceResultsExportFormat = 'csv' | 'xlsx';

export interface RaceResultsExportFile {
  format: RaceResultsExportFormat;
  filename: string;
  contentType: string;
  body: Buffer;
}

@Injectable()
export class RacesService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RacesService.name);
  private scheduledStartTimer: ReturnType<typeof setInterval> | null = null;
  private processingScheduledStarts = false;

  constructor(
    @InjectRepository(Race)
    private readonly racesRepo: Repository<Race>,
    @InjectRepository(Leg)
    private readonly legsRepo: Repository<Leg>,
    @InjectRepository(RaceApplication)
    private readonly applicationsRepo: Repository<RaceApplication>,
    @InjectRepository(RaceResult)
    private readonly resultsRepo: Repository<RaceResult>,
    @InjectRepository(CheckpointPass)
    private readonly checkpointPassRepo: Repository<CheckpointPass>,
    @InjectRepository(Course)
    private readonly coursesRepo: Repository<Course>,
    @InjectRepository(TrackPoint)
    private readonly trackPointsRepo: Repository<TrackPoint>,
    @InjectRepository(Boat)
    private readonly boatsRepo: Repository<Boat>,
    @InjectRepository(User)
    private readonly usersRepo: Repository<User>,
    private readonly notificationsService: NotificationsService,
    private readonly mailService: MailService,
    private eventEmitter: EventEmitter2,
  ) { }

  onModuleInit() {
    // Server-side auto-start so scheduled races fire even if the committee browser is closed/refreshed
    this.scheduledStartTimer = setInterval(() => {
      void this.processDueScheduledStarts();
    }, 2000);
  }

  onModuleDestroy() {
    if (this.scheduledStartTimer) {
      clearInterval(this.scheduledStartTimer);
      this.scheduledStartTimer = null;
    }
  }

  private mergeRaceState(
    current: Record<string, unknown> | null | undefined,
    patch: Record<string, unknown> | null | undefined,
  ): Record<string, unknown> {
    const merged: Record<string, unknown> = { ...(current ?? {}) };
    for (const [key, value] of Object.entries(patch ?? {})) {
      if (value === null) {
        delete merged[key];
      } else {
        merged[key] = value;
      }
    }
    return merged;
  }

  /** Mark pre-start GPS collection active when countdown is armed. */
  private activatePreStartTracking(
    state: Record<string, unknown>,
    scheduledStartAt: string,
  ): Record<string, unknown> {
    const tracking = {
      ...((state.tracking as Record<string, unknown>) || {}),
      preStartActive: true,
      activatedAt: scheduledStartAt,
    };
    return { ...state, tracking };
  }

  /** Clear pre-start tracking flags (countdown cancelled or race started). */
  private clearPreStartTracking(
    state: Record<string, unknown>,
  ): Record<string, unknown> {
    const tracking = {
      ...((state.tracking as Record<string, unknown>) || {}),
    };
    delete tracking.preStartActive;
    delete tracking.activatedAt;
    const next = { ...state };
    if (Object.keys(tracking).length === 0) {
      delete next.tracking;
    } else {
      next.tracking = tracking;
    }
    return next;
  }

  private emitRaceUpdated(race: Race, applicationCount?: number) {
    const capacity = race.capacity ?? race.leg?.capacity ?? null;
    const registrationDeadline =
      race.registrationDeadline ?? race.leg?.registrationDeadline ?? null;
    const count = applicationCount ?? 0;
    const serialized = {
      ...serializeRace({
        ...race,
        capacity,
        registrationDeadline,
        applicationCount: count,
      } as RaceLike),
      capacity,
      ...computeRegistrationState(
        {
          status: race.status,
          registrationDeadline,
          capacity,
        },
        count,
      ),
    };
    this.eventEmitter.emit('race.updated', {
      raceId: race.id,
      status: race.status,
      raceState: race.raceState ?? {},
      courseSnapshot: race.courseSnapshot ?? null,
      race: serialized,
    });
  }

  /** Start OPEN races whose scheduledStartAt has passed (persisted countdown). */
  async processDueScheduledStarts() {
    if (this.processingScheduledStarts) return;
    this.processingScheduledStarts = true;
    try {
      const candidates = await this.racesRepo.find({
        where: [
          { status: RaceStatusEnum.OPEN },
          { status: RaceStatusEnum.IN_PROGRESS },
        ],
        relations: ['course'],
      });
      const now = Date.now();
      for (const race of candidates) {
        try {
          const groupMode = readGroupMode(race.raceState);
          if (groupMode && !groupMode.sameStart) {
            for (const g of groupMode.groups) {
              if (g.startedAt || !g.scheduledStartAt) continue;
              const fireAt = new Date(g.scheduledStartAt).getTime();
              if (!Number.isFinite(fireAt) || fireAt > now) continue;
              await this.startGroupAtScheduledTime(race.id, g.groupId);
            }
            continue;
          }

          if (race.status !== RaceStatusEnum.OPEN) continue;
          const scheduledIso = race.raceState?.scheduledStartAt;
          if (typeof scheduledIso !== 'string') continue;
          const fireAt = new Date(scheduledIso).getTime();
          if (!Number.isFinite(fireAt) || fireAt > now) continue;
          await this.startRaceAtScheduledTime(race);
        } catch (err: any) {
          this.logger.error(`Scheduled start failed for race ${race.id}: ${err?.message || err}`);
        }
      }
    } finally {
      this.processingScheduledStarts = false;
    }
  }

  private async ensureCourseSnapshot(race: Race) {
    if (race.courseSnapshot || !race.courseId) return;
    const courseForSnapshot =
      race.course ||
      (await this.coursesRepo.findOne({ where: { id: race.courseId } }));
    if (courseForSnapshot) {
      race.courseSnapshot = JSON.parse(JSON.stringify(courseForSnapshot));
    }
  }

  private async syncBoatCoursesFromGroupMode(race: Race) {
    if (!race.legId) return;
    const apps = await this.applicationsRepo.find({
      where: countedApplicationWhere(race.legId),
      relations: ['boat'],
    });
    for (const app of apps) {
      if (!app.boat) continue;
      const courseId = resolveCourseIdForGroup(race, effectiveGroupId(race, app));
      if (app.boat.courseId !== courseId) {
        app.boat.courseId = courseId;
        await this.boatsRepo.save(app.boat);
      }
    }
  }

  private markAllGroupsStarted(groupMode: RaceGroupMode, startedAt: string): RaceGroupMode {
    return {
      ...groupMode,
      groups: groupMode.groups.map((g) => ({
        ...g,
        startedAt: g.startedAt || startedAt,
        scheduledStartAt: null,
      })),
    };
  }

  private async startRaceAtScheduledTime(race: Race) {
    // Re-read to avoid racing with a concurrent committee start
    const fresh = await this.racesRepo.findOne({
      where: { id: race.id },
      relations: ['course'],
    });
    if (!fresh || fresh.status !== RaceStatusEnum.OPEN) return;
    if (typeof fresh.raceState?.scheduledStartAt !== 'string') return;

    const startedAt = new Date().toISOString();
    fresh.status = RaceStatusEnum.IN_PROGRESS;
    await this.ensureCourseSnapshot(fresh);

    let state = { ...(fresh.raceState || {}) };
    state.startedAt = startedAt;
    delete state.scheduledStartAt;
    const groupMode = readGroupMode(state);
    if (groupMode) {
      state = writeGroupMode(state, this.markAllGroupsStarted(groupMode, startedAt));
    }
    state = this.clearPreStartTracking(state);
    fresh.raceState = state;

    const saved = await this.racesRepo.save(fresh);
    await this.syncBoatCoursesFromGroupMode(saved);
    this.logger.log(`Race ${saved.id} auto-started from scheduledStartAt`);
    this.eventEmitter.emit('race.started', { raceId: saved.id });
    this.emitRaceUpdated(saved);
  }

  private async startGroupAtScheduledTime(raceId: string, groupId: string) {
    const fresh = await this.racesRepo.findOne({
      where: { id: raceId },
      relations: ['course'],
    });
    if (!fresh) return;
    if (
      fresh.status !== RaceStatusEnum.OPEN &&
      fresh.status !== RaceStatusEnum.IN_PROGRESS
    ) {
      return;
    }

    let groupMode = readGroupMode(fresh.raceState);
    if (!groupMode || groupMode.sameStart) return;
    const entry = groupMode.groups.find((g) => g.groupId === groupId);
    if (!entry || entry.startedAt || !entry.scheduledStartAt) return;

    const startedAt = new Date().toISOString();
    const wasOpen = fresh.status === RaceStatusEnum.OPEN;
    if (wasOpen) {
      fresh.status = RaceStatusEnum.IN_PROGRESS;
      await this.ensureCourseSnapshot(fresh);
    }

    groupMode = patchGroupEntry(groupMode, groupId, {
      startedAt,
      scheduledStartAt: null,
    });

    let state = { ...(fresh.raceState || {}) };
    if (!state.startedAt) state.startedAt = startedAt;
    state = writeGroupMode(state, groupMode);

    const stillPending = groupMode.groups.some((g) => g.scheduledStartAt && !g.startedAt);
    if (!stillPending) {
      delete state.scheduledStartAt;
      state = this.clearPreStartTracking(state);
    } else {
      const next = earliestGroupScheduledStart(groupMode);
      if (next) {
        state.scheduledStartAt = next;
        state = this.activatePreStartTracking(state, next);
      }
    }
    fresh.raceState = state;

    const saved = await this.racesRepo.save(fresh);
    await this.syncBoatCoursesFromGroupMode(saved);
    this.logger.log(`Race ${saved.id} group ${groupId} auto-started`);
    if (wasOpen) {
      this.eventEmitter.emit('race.started', { raceId: saved.id });
    }
    this.emitRaceUpdated(saved);
  }

  /** Groups available to a race: its regatta's own groups, or its trophy's groups. */
  private async getRaceGroupOptions(race: Race) {
    const leg = race.legId ? await this.legsRepo.findOne({ where: { id: race.legId } }) : null;
    if (!leg) return [];
    const where = leg.trophyId ? { trophyId: leg.trophyId } : { legId: leg.id };
    return this.applicationsRepo.manager.getRepository(TrophyGroup).find({
      where,
      order: { sortOrder: 'ASC', createdAt: 'ASC' },
    });
  }

  /** Committee view: every boat of the race with its regatta group and its group for this race. */
  async getRaceGroupAssignments(id: string, user: SessionUser) {
    const race = await this.loadRace(id);
    this.assertCanManageRace(race, user);
    if (!race.legId) throw new BadRequestException('Bu yarış bir ayağa bağlı değil.');

    const groups = await this.getRaceGroupOptions(race);
    const apps = await this.applicationsRepo.find({
      where: countedApplicationWhere(race.legId),
      relations: ['boat'],
      order: { createdAt: 'ASC' },
    });
    const overrides = readGroupOverrides(race);

    return {
      raceId: race.id,
      groups: groups.map((g) => ({ id: g.id, name: g.name, capacity: g.capacity ?? null })),
      boats: apps.map((app) => {
        const identity = resolveApplicationBoatIdentity(app);
        const groupId = effectiveGroupId(race, app);
        return {
          applicationId: app.id,
          boatName: identity.boatName,
          sailNumber: identity.sailNumber,
          skipperName: app.name || null,
          defaultGroupId: app.groupId ?? null,
          groupId,
          overridden: Object.prototype.hasOwnProperty.call(overrides, app.id),
        };
      }),
    };
  }

  /** Move one boat to another group for this race only (regatta group is untouched). */
  async setRaceGroupAssignment(
    id: string,
    dto: { applicationId: string; groupId?: string | null; reset?: boolean },
    user: SessionUser,
  ) {
    const race = await this.loadRace(id);
    this.assertCanManageRace(race, user);
    if (!race.legId) throw new BadRequestException('Bu yarış bir ayağa bağlı değil.');

    const app = await this.applicationsRepo.findOne({
      where: { id: dto.applicationId, legId: race.legId },
    });
    if (!app) throw new NotFoundException('Başvuru bulunamadı');

    const overrides = { ...readGroupOverrides(race) };
    const targetGroupId = dto.groupId ? String(dto.groupId) : null;

    if (dto.reset || targetGroupId === (app.groupId ?? null)) {
      delete overrides[app.id];
    } else {
      if (targetGroupId) {
        const groups = await this.getRaceGroupOptions(race);
        if (!groups.some((g) => g.id === targetGroupId)) {
          throw new BadRequestException('Grup bu yarışa ait değil.');
        }
      }
      overrides[app.id] = targetGroupId;
    }

    race.groupOverrides = overrides;
    const saved = await this.racesRepo.save(race);
    const groupMode = readGroupMode(saved.raceState);
    if (groupMode && !groupMode.sameCourse) {
      // Groups sail different courses: the moved boat must follow its new group's course.
      await this.syncBoatCoursesFromGroupMode(saved);
    }
    this.emitRaceUpdated(saved);
    return this.getRaceGroupAssignments(id, user);
  }

  async applyGroupStartConfig(
    id: string,
    dto: GroupStartConfigDto,
    user: SessionUser,
  ) {
    const race = await this.loadRace(id);
    this.assertCanManageRace(race, user);

    if (!dto.groups?.length) {
      throw new BadRequestException('En az bir grup gerekli.');
    }

    const courseIdsNeeded = new Set<string>();
    if (dto.sameCourse) {
      const shared = dto.courseId?.trim() || dto.groups[0]?.courseId?.trim();
      if (!shared) throw new BadRequestException('Ortak parkur seçilmelidir.');
      courseIdsNeeded.add(shared);
    } else {
      for (const g of dto.groups) {
        const cid = g.courseId?.trim();
        if (!cid) {
          throw new BadRequestException(`Grup için parkur seçilmedi: ${g.groupName || g.groupId}`);
        }
        courseIdsNeeded.add(cid);
      }
    }

    const courses = await this.coursesRepo.find({
      where: { id: In([...courseIdsNeeded]) },
    });
    const courseById = new Map(courses.map((c) => [c.id, c]));
    for (const cid of courseIdsNeeded) {
      if (!courseById.has(cid)) {
        throw new NotFoundException(`Parkur bulunamadı: ${cid}`);
      }
    }

    const sharedCourseId = dto.sameCourse
      ? (dto.courseId?.trim() || dto.groups[0].courseId!.trim())
      : null;

    const groups: RaceGroupModeEntry[] = dto.groups.map((g) => {
      const courseId = dto.sameCourse
        ? sharedCourseId
        : (g.courseId?.trim() || null);
      const course = courseId ? courseById.get(courseId) : null;
      return {
        groupId: g.groupId,
        groupName: g.groupName || g.groupId,
        courseId,
        courseSnapshot: course ? JSON.parse(JSON.stringify(course)) : null,
        scheduledStartAt: null,
        startedAt: null,
      };
    });

    const groupMode: RaceGroupMode = {
      sameCourse: dto.sameCourse,
      sameStart: dto.sameStart,
      groups,
    };

    if (dto.sameCourse && sharedCourseId) {
      race.courseId = sharedCourseId;
      (race as Race & { course?: Course | null }).course = null;
      const course = courseById.get(sharedCourseId)!;
      race.courseSnapshot = JSON.parse(JSON.stringify(course));
    } else if (!dto.sameCourse) {
      // Keep race.courseId as first group's course for legacy map views.
      const firstCourseId = groups[0]?.courseId ?? null;
      if (firstCourseId) {
        race.courseId = firstCourseId;
        (race as Race & { course?: Course | null }).course = null;
        const course = courseById.get(firstCourseId);
        race.courseSnapshot = course ? JSON.parse(JSON.stringify(course)) : null;
      }
    }

    let state = { ...(race.raceState || {}) };
    state = writeGroupMode(state, groupMode);
    race.raceState = state;

    const saved = await this.racesRepo.save(race);
    await this.syncBoatCoursesFromGroupMode(saved);
    this.emitRaceUpdated(saved);
    return this.findOne(saved.id);
  }

  async handleGroupStartAction(
    id: string,
    dto: GroupStartActionDto,
    user: SessionUser,
  ) {
    const race = await this.loadRace(id);
    this.assertCanManageRace(race, user);

    let groupMode = readGroupMode(race.raceState);
    if (!groupMode) {
      throw new BadRequestException('Grup start yapılandırması yok.');
    }
    if (groupMode.sameStart) {
      throw new BadRequestException(
        'Aynı start modunda grup bazlı start kullanılamaz; yarış startını kullanın.',
      );
    }

    const entry = groupMode.groups.find((g) => g.groupId === dto.groupId);
    if (!entry) throw new BadRequestException('Grup bulunamadı.');

    if (dto.action === 'cancel_schedule') {
      groupMode = patchGroupEntry(groupMode, dto.groupId, { scheduledStartAt: null });
      let state = writeGroupMode({ ...(race.raceState || {}) }, groupMode);
      const next = earliestGroupScheduledStart(groupMode);
      if (next) {
        state.scheduledStartAt = next;
        state = this.activatePreStartTracking(state, next);
      } else {
        delete state.scheduledStartAt;
        state = this.clearPreStartTracking(state);
      }
      race.raceState = state;
      const saved = await this.racesRepo.save(race);
      this.emitRaceUpdated(saved);
      return this.findOne(saved.id);
    }

    if (dto.action === 'schedule') {
      if (entry.startedAt) {
        throw new BadRequestException('Bu grup zaten start aldı.');
      }
      let scheduledIso = dto.scheduledStartAt;
      if (!scheduledIso) {
        if (!dto.delayMinutes) {
          throw new BadRequestException('delayMinutes veya scheduledStartAt gerekli.');
        }
        scheduledIso = new Date(Date.now() + dto.delayMinutes * 60 * 1000).toISOString();
      }
      groupMode = patchGroupEntry(groupMode, dto.groupId, {
        scheduledStartAt: scheduledIso,
      });
      let state = writeGroupMode({ ...(race.raceState || {}) }, groupMode);
      const next = earliestGroupScheduledStart(groupMode)!;
      state.scheduledStartAt = next;
      state = this.activatePreStartTracking(state, next);
      race.raceState = state;
      const saved = await this.racesRepo.save(race);
      this.eventEmitter.emit('race.countdown.started', {
        raceId: saved.id,
        scheduledStartAt: next,
        groupId: dto.groupId,
        userId: user.sub,
      });
      this.emitRaceUpdated(saved);
      return this.findOne(saved.id);
    }

    if (dto.action === 'start') {
      if (entry.startedAt) {
        throw new BadRequestException('Bu grup zaten start aldı.');
      }
      const startedAt = new Date().toISOString();
      const wasOpen = race.status === RaceStatusEnum.OPEN;
      if (wasOpen) {
        race.status = RaceStatusEnum.IN_PROGRESS;
        await this.ensureCourseSnapshot(race);
      }
      groupMode = patchGroupEntry(groupMode, dto.groupId, {
        startedAt,
        scheduledStartAt: null,
      });
      let state = { ...(race.raceState || {}) };
      if (!state.startedAt) state.startedAt = startedAt;
      state = writeGroupMode(state, groupMode);
      const stillPending = groupMode.groups.some((g) => g.scheduledStartAt && !g.startedAt);
      if (!stillPending) {
        delete state.scheduledStartAt;
        state = this.clearPreStartTracking(state);
      } else {
        const next = earliestGroupScheduledStart(groupMode);
        if (next) {
          state.scheduledStartAt = next;
          state = this.activatePreStartTracking(state, next);
        }
      }
      race.raceState = state;
      const saved = await this.racesRepo.save(race);
      await this.syncBoatCoursesFromGroupMode(saved);
      if (wasOpen) {
        this.eventEmitter.emit('race.started', { raceId: saved.id, userId: user.sub });
      }
      this.emitRaceUpdated(saved);
      return this.findOne(saved.id);
    }

    throw new BadRequestException('Geçersiz grup start işlemi');
  }

  private async withCount(race: Race) {
    const applicationCount = race.legId
      ? await this.applicationsRepo.count({ where: countedApplicationWhere(race.legId) })
      : 0;
    const capacity = race.capacity ?? race.leg?.capacity ?? null;
    const registrationDeadline =
      race.registrationDeadline ?? race.leg?.registrationDeadline ?? null;
    const serialized = serializeRace({
      ...race,
      capacity,
      registrationDeadline,
      applicationCount,
      leg: race.leg
        ? {
            id: race.leg.id,
            title: race.leg.title,
            kind: race.leg.kind,
            trophyId: race.leg.trophyId,
            location: race.leg.location,
            venue: race.leg.venue,
            organizer: race.leg.organizer,
            boatClass: race.leg.boatClass,
            capacity: race.leg.capacity,
            assignedCommitteeId: race.leg.assignedCommitteeId,
          }
        : null,
    } as RaceLike);
    const reg = computeRegistrationState(
      {
        status: race.status,
        registrationDeadline,
        capacity,
      },
      applicationCount,
    );
    return { ...serialized, capacity, ...reg };
  }

  private async loadRace(id: string) {
    const race = await this.racesRepo.findOne({
      where: { id },
      relations: ['course', 'leg'],
    });
    if (!race) throw new NotFoundException('Yarış bulunamadı');
    return race;
  }

  private assertCommitteeAssigned(race: Race, user: SessionUser) {
    if (user.role !== UserRoleEnum.COMMITTEE) return;
    const assignedId = race.leg?.assignedCommitteeId;
    if (assignedId !== user.sub) {
      throw new ForbiddenException('Bu yarış size atanmamış.');
    }
  }

  private assertAdminOwnsRace(race: Race, user: SessionUser) {
    if (user.role !== UserRoleEnum.ADMIN) return;
    const ownerId = race.leg?.createdById ?? race.createdById;
    if (ownerId !== user.sub) {
      throw new ForbiddenException('Bu yarış size ait değil.');
    }
  }

  private assertCanManageRace(race: Race, user: SessionUser) {
    this.assertCommitteeAssigned(race, user);
    this.assertAdminOwnsRace(race, user);
  }

  private static readonly COMMITTEE_RACE_METADATA_FIELDS = [
    'title',
    'description',
    'startDate',
    'endDate',
  ] as const;

  private assertCommitteeNotEditingMetadata(dto: UpdateRaceDto, user: SessionUser) {
    if (user.role !== UserRoleEnum.COMMITTEE) return;
    const hasMetadataChange = RacesService.COMMITTEE_RACE_METADATA_FIELDS.some(
      (key) => dto[key] !== undefined,
    );
    if (hasMetadataChange) {
      throw new ForbiddenException('Hakem yarış bilgilerini düzenleyemez.');
    }
  }

  private async resolveCommitteeId(committeeId: string): Promise<string> {
    const referee = await this.usersRepo.findOne({ where: { id: committeeId } });
    if (!referee || referee.role !== UserRoleEnum.COMMITTEE) {
      throw new BadRequestException('Geçerli bir hakem seçilmelidir.');
    }
    return referee.id;
  }

  /** Leg applications with this race's per-race group moves applied (read-only copies). */
  private async getLegApplications(race: Race) {
    const legId = race.legId!;
    const apps = await this.applicationsRepo.find({
      where: {
        legId,
        status: In([
          ApplicationStatusEnum.APPROVED,
          ApplicationStatusEnum.CHECKED_IN,
          ApplicationStatusEnum.DNS,
          ApplicationStatusEnum.DNF,
          ApplicationStatusEnum.DSQ,
        ]),
      },
      relations: ['boat', 'group'],
      order: { createdAt: 'ASC' },
    });
    return overlayRaceGroups(this.applicationsRepo.manager, race, apps);
  }

  async findAllManage(user?: SessionUser, status?: string) {
    const qb = this.racesRepo
      .createQueryBuilder('race')
      .leftJoinAndSelect('race.course', 'course')
      .leftJoinAndSelect('race.leg', 'leg')
      .orderBy('race.startDate', 'ASC');

    if (user?.role === UserRoleEnum.COMMITTEE) {
      qb.andWhere('leg.assignedCommitteeId = :userId', { userId: user.sub });
    } else if (user?.role === UserRoleEnum.ADMIN) {
      qb.andWhere('leg.createdById = :userId', { userId: user.sub });
    }

    if (status) {
      const statuses = status.split(',');
      qb.andWhere('race.status IN (:...statuses)', { statuses });
    }

    const races = await qb.getMany();
    return Promise.all(races.map((r) => this.withCount(r)));
  }

  async findPublic() {
    const races = await this.racesRepo.find({
      where: [
        { status: RaceStatusEnum.OPEN },
        { status: RaceStatusEnum.IN_PROGRESS },
        { status: RaceStatusEnum.FINISHED },
      ],
      relations: ['course', 'leg'],
      order: { startDate: 'ASC' },
    });
    return Promise.all(races.map((r) => this.withCount(r)));
  }

  async findOne(id: string, user?: SessionUser) {
    const race = await this.loadRace(id);
    if (user) this.assertCanManageRace(race, user);
    return this.withCount(race);
  }

  async create(_dto: CreateRaceDto, _createdById: string) {
    throw new BadRequestException(
      'Yarış oluşturmak için POST /legs (regata/tek) veya POST /trophies/:id/legs + POST /legs/:id/races kullanın.',
    );
  }

  private applyStatusChange(race: Race, nextStatus: RaceStatusEnum): void {
    const previous = race.status;

    if (previous === RaceStatusEnum.FINISHED && nextStatus !== RaceStatusEnum.FINISHED) {
      throw new BadRequestException('Tamamlanmış bir yarış tekrar başlatılamaz veya açılamaz.');
    }

    if (nextStatus === RaceStatusEnum.FINISHED && previous !== RaceStatusEnum.FINISHED) {
      const now = new Date().toISOString();
      const startedAt = race.raceState?.startedAt;
      let durationSeconds = 0;
      if (startedAt) {
        durationSeconds = Math.floor((new Date(now).getTime() - new Date(startedAt as string).getTime()) / 1000);
      }
      race.raceState = {
        ...(race.raceState ?? {}),
        finishedAt: now,
        durationSeconds,
      };
    }

    if (nextStatus === RaceStatusEnum.SUSPENDED && previous !== RaceStatusEnum.SUSPENDED) {
      race.raceState = {
        ...(race.raceState ?? {}),
        statusBeforeSuspend: previous,
      };
      race.status = RaceStatusEnum.SUSPENDED;
      return;
    }

    if (previous === RaceStatusEnum.SUSPENDED && nextStatus !== RaceStatusEnum.SUSPENDED) {
      race.status = nextStatus;
      const { statusBeforeSuspend: _removed, ...rest } = race.raceState ?? {};
      race.raceState = rest;
      return;
    }

    race.status = nextStatus;
  }

  /**
   * Close an IN_PROGRESS race and finalize results.
   * Finishers keep FINISHED; boats that started but missed marks become DNF; never-started → DNS.
   * Used by referee "finish" and by auto-finish when the last boat completes the course.
   */
  async closeRaceAsFinished(
    raceId: string,
    opts: { userId?: string | null; notifyReferee?: boolean } = {},
  ): Promise<Race | null> {
    const race = await this.loadRace(raceId);
    if (race.status !== RaceStatusEnum.IN_PROGRESS) {
      return null;
    }

    const now = new Date().toISOString();
    const state = { ...(race.raceState || {}) };
    state.finishedAt = now;
    if (state.startedAt) {
      state.durationSeconds = Math.floor(
        (new Date(now).getTime() - new Date(state.startedAt as string).getTime()) / 1000,
      );
    }
    race.status = RaceStatusEnum.FINISHED;
    race.raceState = state;

    await this.racesRepo.save(race);
    await this.finalizeRaceResults(race.id, { notifyReferee: opts.notifyReferee !== false });

    const saved = await this.loadRace(raceId);
    this.emitRaceUpdated(saved);
    this.eventEmitter.emit('race.finished', {
      raceId: saved.id,
      userId: opts.userId ?? null,
    });
    return saved;
  }

  /**
   * When every approved/checked-in boat has completed all race targets, close the race.
   * The first boat finishing must NOT end the race — only the last unfinished boat's finish does.
   */
  async tryAutoFinishWhenFleetComplete(raceId: string): Promise<boolean> {
    const race = await this.loadRace(raceId);
    if (race.status !== RaceStatusEnum.IN_PROGRESS || !race.legId) {
      return false;
    }

    const targets = this.getRaceTargets(race);
    if (targets.length === 0) return false;

    const apps = await this.applicationsRepo.find({
      where: {
        legId: race.legId,
        status: In([
          ApplicationStatusEnum.APPROVED,
          ApplicationStatusEnum.CHECKED_IN,
        ]),
      },
    });
    if (apps.length === 0) return false;

    const allPasses = await this.checkpointPassRepo.find({ where: { raceId } });
    const passesByApp = new Map<string, CheckpointPass[]>();
    for (const pass of allPasses) {
      if (!passesByApp.has(pass.applicationId)) {
        passesByApp.set(pass.applicationId, []);
      }
      passesByApp.get(pass.applicationId)!.push(pass);
    }

    const fleetComplete = apps.every((app) => {
      const passed = passedIndexSet(passesByApp.get(app.id) ?? []);
      return allCheckpointsPassed(passed, targets.length);
    });
    if (!fleetComplete) return false;

    this.logger.log(
      `Race ${raceId}: all ${apps.length} boat(s) finished course — auto-closing race`,
    );
    const closed = await this.closeRaceAsFinished(raceId, { userId: null });
    return Boolean(closed);
  }

  async handleRaceAction(id: string, dto: RaceActionDto, user: SessionUser) {
    const race = await this.loadRace(id);

    if (!['COMMITTEE', 'ADMIN', 'SUPER_ADMIN'].includes(user.role)) {
      throw new ForbiddenException('Bu işlem için yetkiniz yok');
    }
    this.assertCanManageRace(race, user);

    const { action, reason } = dto;

    if (action === 'finish') {
      const closed = await this.closeRaceAsFinished(id, { userId: user.sub });
      if (!closed) {
        throw new BadRequestException('Yarış yalnızca devam ederken bitirilebilir');
      }
      return this.findOne(id);
    } else if (action === 'abandon') {
      race.status = RaceStatusEnum.CANCELLED;
      if (!race.title.startsWith('TAMAMLANAMAYAN ')) {
        race.title = `TAMAMLANAMAYAN ${race.title}`;
      }
      const now = new Date().toISOString();
      const state = { ...(race.raceState || {}) };
      state.abandonReason = reason;
      state.finishedAt = now;
      if (state.startedAt) {
        state.durationSeconds = Math.floor((new Date(now).getTime() - new Date(state.startedAt as string).getTime()) / 1000);
      }
      race.raceState = state;
      await this.racesRepo.save(race);
      await this.finalizeRaceResults(race.id);
    } else if (action === 'restart') {
      race.status = RaceStatusEnum.OPEN;
      let state = { ...(race.raceState || {}) };
      delete state.startedAt;
      delete state.statusBeforeSuspend;
      delete state.statusBeforeClose;
      delete state.statusBeforeCancel;
      delete state.finishedAt;
      delete state.durationSeconds;
      delete state.scheduledStartAt;
      const gm = readGroupMode(state);
      if (gm) {
        state = writeGroupMode(state, {
          ...gm,
          groups: gm.groups.map((g) => ({
            ...g,
            startedAt: null,
            scheduledStartAt: null,
          })),
        });
      }
      state.restartReason = reason;
      state = this.clearPreStartTracking(state);
      race.raceState = state;

      await this.racesRepo.save(race);

      await this.checkpointPassRepo.delete({ raceId: race.id });
      await this.trackPointsRepo.delete({ raceId: race.id });
      await this.resultsRepo.delete({ raceId: race.id });
    } else {
      throw new BadRequestException('Geçersiz işlem');
    }

    const saved = await this.loadRace(id);
    this.emitRaceUpdated(saved);
    if (action === 'abandon') {
      this.eventEmitter.emit('race.cancelled', {
        raceId: saved.id,
        userId: user.sub,
      });
    }
    return this.findOne(id);
  }

  async update(id: string, dto: UpdateRaceDto, user?: SessionUser) {
    const race = await this.loadRace(id);

    if (!user || !['COMMITTEE', 'ADMIN', 'SUPER_ADMIN'].includes(user.role)) {
      throw new ForbiddenException('Bu işlem için yetkiniz yok');
    }
    this.assertCanManageRace(race, user);
    this.assertCommitteeNotEditingMetadata(dto, user);

    const previousStatus = race.status;
    const previousScheduledStartAt =
      typeof race.raceState?.scheduledStartAt === 'string'
        ? race.raceState.scheduledStartAt
        : null;
    let countdownStarted = false;
    let countdownScheduledAt: string | null = null;

    if (dto.title !== undefined) race.title = dto.title;
    if (dto.description !== undefined) race.description = dto.description ?? null;
    if (dto.startDate !== undefined) race.startDate = dto.startDate ? new Date(dto.startDate) : null;
    if (dto.endDate !== undefined) race.endDate = dto.endDate ? new Date(dto.endDate) : null;
    if (dto.status !== undefined) {
      this.applyStatusChange(race, dto.status);
      if (dto.status === RaceStatusEnum.FINISHED) {
        await this.finalizeRaceResults(race.id);
      }
      if (dto.status === RaceStatusEnum.CANCELLED && previousStatus !== RaceStatusEnum.CANCELLED) {
        if (!race.title.startsWith('TAMAMLANAMAYAN ')) {
          race.title = `TAMAMLANAMAYAN ${race.title}`;
        }
      } else if (dto.status !== RaceStatusEnum.CANCELLED && previousStatus === RaceStatusEnum.CANCELLED) {
        if (race.title.startsWith('TAMAMLANAMAYAN ')) {
          race.title = race.title.replace('TAMAMLANAMAYAN ', '');
        }
      }
    }
    if (dto.raceState !== undefined) {
      race.raceState = this.mergeRaceState(race.raceState, dto.raceState);
    }

    const nextScheduledStartAt =
      typeof race.raceState?.scheduledStartAt === 'string'
        ? race.raceState.scheduledStartAt
        : null;
    if (nextScheduledStartAt && nextScheduledStartAt !== previousScheduledStartAt) {
      race.raceState = this.activatePreStartTracking(
        { ...(race.raceState || {}) },
        nextScheduledStartAt,
      );
      countdownStarted = true;
      countdownScheduledAt = nextScheduledStartAt;
    } else if (!nextScheduledStartAt && previousScheduledStartAt) {
      race.raceState = this.clearPreStartTracking({ ...(race.raceState || {}) });
    }

    let courseSnapshotChanged = false;
    const previousCourseId = race.courseId;
    const applyActiveCourseChange = async (nextCourseId: string | null) => {
      if (nextCourseId) {
        const course = await this.coursesRepo.findOne({ where: { id: nextCourseId } });
        if (!course) throw new NotFoundException('Seçilen parkur bulunamadı.');
      }
      if (nextCourseId === race.courseId) return;
      race.courseId = nextCourseId;
      // Clear the loaded relation so TypeORM save does not write the old FK back.
      (race as Race & { course?: Course | null }).course = null;
      // Changing the active course invalidates a stale snapshot (race control
      // would otherwise keep showing the old layout).
      if (dto.courseSnapshot === undefined) {
        if (race.status === RaceStatusEnum.IN_PROGRESS && race.courseId) {
          const courseForSnapshot = await this.coursesRepo.findOne({
            where: { id: race.courseId },
          });
          race.courseSnapshot = courseForSnapshot
            ? JSON.parse(JSON.stringify(courseForSnapshot))
            : null;
          courseSnapshotChanged = true;
        } else {
          race.courseSnapshot = null;
          courseSnapshotChanged = true;
        }
      }
    };

    if (dto.courseId !== undefined) {
      await applyActiveCourseChange(dto.courseId ?? null);
    }
    if (dto.courseIds !== undefined) {
      race.courseIds = (dto.courseIds ?? []).filter(Boolean);
      // Keep active course aligned with the admin/committee pool so sailor + referee views stay consistent.
      if (dto.courseId === undefined) {
        if (race.courseIds.length === 1) {
          await applyActiveCourseChange(race.courseIds[0]);
        } else if (race.courseIds.length === 0) {
          await applyActiveCourseChange(null);
        } else if (race.courseId && !race.courseIds.includes(race.courseId)) {
          await applyActiveCourseChange(null);
        }
      }
    }
    if (dto.courseSnapshot !== undefined) {
      race.courseSnapshot = dto.courseSnapshot;
      courseSnapshotChanged = true;
    }

    if (race.status === RaceStatusEnum.IN_PROGRESS && !race.courseSnapshot && race.courseId) {
      const courseForSnapshot = await this.coursesRepo.findOne({ where: { id: race.courseId } });
      if (courseForSnapshot) {
        race.courseSnapshot = JSON.parse(JSON.stringify(courseForSnapshot));
      }
    }

    if (
      dto.status === RaceStatusEnum.IN_PROGRESS &&
      previousStatus !== RaceStatusEnum.IN_PROGRESS
    ) {
      let state = { ...(race.raceState || {}) };
      delete state.scheduledStartAt;
      if (!state.startedAt) {
        state.startedAt = new Date().toISOString();
      }
      const gm = readGroupMode(state);
      if (gm && (gm.sameStart || !gm.groups.some((g) => g.startedAt))) {
        state = writeGroupMode(
          state,
          this.markAllGroupsStarted(gm, String(state.startedAt)),
        );
      }
      state = this.clearPreStartTracking(state);
      race.raceState = state;
      countdownStarted = false;
    }

    const saved = await this.racesRepo.save(race);

    const groupModeAfter = readGroupMode(saved.raceState);
    if (groupModeAfter && !groupModeAfter.sameCourse) {
      await this.syncBoatCoursesFromGroupMode(saved);
    } else if (saved.courseId !== previousCourseId) {
      // Fleet boats inherit the race course for GPS / sailor tracking — keep them in sync.
      await this.boatsRepo.update(
        { raceId: saved.id },
        { courseId: saved.courseId },
      );
    }

    const result = await this.findOne(saved.id);

    const ctx = {
      raceTitle: saved.title,
      raceLocation: saved.leg?.location ?? '',
      raceStatus: saved.status,
    };

    if (dto.status !== undefined && dto.status !== previousStatus) {
      this.notificationsService.dispatchAsync(NotificationEventEnum.RACE_STATUS_CHANGED, ctx);
      
      const statusEventMap: Record<string, string> = {
        [RaceStatusEnum.OPEN]: 'race.opened',
        [RaceStatusEnum.IN_PROGRESS]: 'race.started',
        [RaceStatusEnum.FINISHED]: 'race.finished',
        [RaceStatusEnum.CANCELLED]: 'race.cancelled',
        [RaceStatusEnum.SUSPENDED]: 'race.suspended',
      };
      const eventName = statusEventMap[dto.status];
      if (eventName) {
        this.eventEmitter.emit(eventName, {
          raceId: saved.id,
          userId: user?.sub,
        });
      }
    } else {
      this.notificationsService.dispatchAsync(NotificationEventEnum.RACE_UPDATED, ctx);
    }
    
    if (courseSnapshotChanged) {
      this.eventEmitter.emit('course.updated', {
        raceId: saved.id,
        courseSnapshot: saved.courseSnapshot,
      });
    }

    if (countdownStarted && countdownScheduledAt) {
      this.eventEmitter.emit('race.countdown.started', {
        raceId: saved.id,
        scheduledStartAt: countdownScheduledAt,
        userId: user?.sub,
      });
    }

    this.emitRaceUpdated(saved);
    return result;
  }

  async remove(id: string, user?: SessionUser) {
    const race = await this.loadRace(id);

    if (!user || !['ADMIN', 'SUPER_ADMIN'].includes(user.role)) {
      throw new ForbiddenException('Yarış silme yetkisi yalnızca yöneticilerdedir.');
    }
    this.assertAdminOwnsRace(race, user);

    const ctx = {
      raceTitle: race.title,
      raceLocation: race.leg?.location ?? '',
    };

    const result = await this.racesRepo.delete({ id });
    if (!result.affected) throw new NotFoundException('Yarış silinemedi');

    this.notificationsService.dispatchAsync(NotificationEventEnum.RACE_DELETED, ctx);
    return { ok: true };
  }

  async cloneRace(id: string, createdById: string, user?: SessionUser) {
    const race = await this.loadRace(id);
    if (user) this.assertAdminOwnsRace(race, user);
    if (!race.legId) {
      throw new BadRequestException('Bu yarış bir ayağa bağlı değil.');
    }

    const existing = await this.racesRepo.find({
      where: { legId: race.legId },
      select: ['raceOrder'],
    });
    const maxOrder = existing.reduce((max, r) => Math.max(max, r.raceOrder ?? 0), 0);

    const clone = this.racesRepo.create({
      title: `[KOPYA] ${race.title}`,
      description: race.description,
      startDate: race.startDate,
      endDate: race.endDate,
      status: RaceStatusEnum.DRAFT,
      courseId: race.courseId,
      courseIds: race.courseIds ?? [],
      raceState: {},
      createdById,
      legId: race.legId,
      raceOrder: maxOrder + 1,
    });
    const saved = await this.racesRepo.save(clone);
    return this.findOne(saved.id);
  }

  async submitApplication(raceId: string, dto: RaceApplicationDto, user?: SessionUser) {
    const race = await this.loadRace(raceId);
    if (!race.legId) {
      throw new BadRequestException('Bu yarış bir ayağa bağlı değil.');
    }
    throw new BadRequestException(
      `Başvurular ayak üzerinden alınır. POST /legs/${race.legId}/applications kullanın.`,
    );
  }

  async recordCheckpointPass(raceId: string, dto: RecordCheckpointPassDto, user?: SessionUser) {
    const race = await this.loadRace(raceId);

    if (!race.legId) throw new BadRequestException('Bu yarış bir ayağa bağlı değil.');

    const app = await this.applicationsRepo.findOne({
      where: { id: dto.applicationId, legId: race.legId },
    });
    if (!app) throw new NotFoundException('Başvuru bulunamadı');

    // Idempotency: if this application already has a pass for this checkpoint, update it
    const existing = await this.checkpointPassRepo.findOne({
      where: { applicationId: dto.applicationId, raceId, checkpointIndex: dto.checkpointIndex },
    });

    // Count how many other applications already passed this checkpoint (for rank)
    const passedCount = await this.checkpointPassRepo.count({
      where: { raceId, checkpointIndex: dto.checkpointIndex },
    });
    const rank = existing ? (existing.rank ?? passedCount) : passedCount + 1;

    const source = dto.source === CHECKPOINT_PASS_SOURCE_COMMITTEE
      ? CHECKPOINT_PASS_SOURCE_COMMITTEE
      : CHECKPOINT_PASS_SOURCE_GPS;

    if (existing) {
      existing.passedAt = new Date(dto.passedAt);
      existing.elapsedSeconds = dto.elapsedSeconds ?? null;
      existing.rank = rank;
      existing.source = source;
      if (dto.crossLat != null) existing.crossLat = dto.crossLat;
      if (dto.crossLng != null) existing.crossLng = dto.crossLng;
      await this.checkpointPassRepo.save(existing);
      return { ok: true, id: existing.id, rank };
    }

    const pass = this.checkpointPassRepo.create({
      raceId,
      applicationId: dto.applicationId,
      checkpointIndex: dto.checkpointIndex,
      checkpointId: dto.checkpointId,
      passedAt: new Date(dto.passedAt),
      elapsedSeconds: dto.elapsedSeconds ?? null,
      rank,
      crossLat: dto.crossLat ?? null,
      crossLng: dto.crossLng ?? null,
      source,
    });
    const saved = await this.checkpointPassRepo.save(pass);
    return { ok: true, id: saved.id, rank };
  }

  async reviewRaceResult(
    raceId: string,
    applicationId: string,
    dto: ReviewRaceResultDto,
    user: SessionUser,
  ) {
    const race = await this.loadRace(raceId);
    if (!['COMMITTEE', 'ADMIN', 'SUPER_ADMIN'].includes(user.role)) {
      throw new ForbiddenException('Bu işlem için yetkiniz yok');
    }
    this.assertCanManageRace(race, user);

    if (!race.legId) throw new BadRequestException('Bu yarış bir ayağa bağlı değil.');

    const app = await this.applicationsRepo.findOne({
      where: { id: applicationId, legId: race.legId },
    });
    if (!app) throw new NotFoundException('Başvuru bulunamadı');

    const targets = this.getRaceTargets(race);
    const raceOver =
      race.status === RaceStatusEnum.FINISHED || race.status === RaceStatusEnum.CANCELLED;
    const passedAt =
      (race.raceState?.finishedAt as string | undefined) || new Date().toISOString();

    if (dto.action === 'confirm_pass' || dto.action === 'reject_pass') {
      if (dto.checkpointIndex == null) {
        throw new BadRequestException('checkpointIndex gerekli');
      }
      if (dto.checkpointIndex < 0 || dto.checkpointIndex >= targets.length) {
        throw new BadRequestException('Geçersiz checkpoint');
      }
    }

    if (dto.action === 'confirm_pass') {
      const existing = await this.checkpointPassRepo.findOne({
        where: { applicationId, raceId, checkpointIndex: dto.checkpointIndex },
      });
      if (!existing) {
        const target = targets[dto.checkpointIndex!];
        await this.recordCheckpointPass(raceId, {
          applicationId,
          checkpointIndex: dto.checkpointIndex!,
          checkpointId: target?.id ?? `CP${dto.checkpointIndex}`,
          passedAt,
          source: CHECKPOINT_PASS_SOURCE_COMMITTEE,
        });
      }
    } else if (dto.action === 'reject_pass') {
      await this.checkpointPassRepo.delete({
        applicationId,
        raceId,
        checkpointIndex: dto.checkpointIndex,
      });
      const result = await this.resultsRepo.findOne({ where: { applicationId, raceId } });
      if (result?.committeeAccepted) {
        result.committeeAccepted = false;
        result.committeeAcceptedAt = null;
        await this.resultsRepo.save(result);
      }
    } else if (dto.action === 'accept_race') {
      if (!raceOver) {
        throw new BadRequestException('Yarış bittikten sonra kabul edilebilir.');
      }
      const appPasses = await this.checkpointPassRepo.find({
        where: { applicationId, raceId },
      });
      const passed = passedIndexSet(appPasses);
      const missed = missedCheckpointIndexes(passed, targets.length);
      for (const checkpointIndex of missed) {
        const target = targets[checkpointIndex];
        await this.recordCheckpointPass(raceId, {
          applicationId,
          checkpointIndex,
          checkpointId: target?.id ?? `CP${checkpointIndex}`,
          passedAt,
          source: CHECKPOINT_PASS_SOURCE_COMMITTEE,
        });
      }
      let result = await this.resultsRepo.findOne({ where: { applicationId, raceId } });
      if (!result) {
        result = this.resultsRepo.create({ applicationId, raceId });
      }
      result.committeeAccepted = true;
      result.committeeAcceptedAt = new Date();
      result.status = RaceResultStatusEnum.FINISHED;
      await this.resultsRepo.save(result);
    } else {
      throw new BadRequestException('Geçersiz işlem');
    }

    if (raceOver) {
      await this.finalizeRaceResults(raceId, { notifyReferee: false });
    }

    const saved = await this.loadRace(raceId);
    this.emitRaceUpdated(saved);
    this.eventEmitter.emit('leaderboard.updated', { raceId });
    return this.getStandings(raceId);
  }

  private getTargetsFromCheckpoints(checkpoints: any[] | null | undefined): any[] {
    if (!Array.isArray(checkpoints)) return [];
    return checkpoints.filter((cp) => {
      const k = cp.kind || cp.type;
      return k === 'start' || k === 'buoy' || k === 'gate' || k === 'finish';
    });
  }

  private getRaceTargets(race: Race): any[] {
    const checkpoints =
      (race.courseSnapshot?.checkpoints as any[]) ??
      (race.course?.checkpoints as any[]) ??
      [];
    return this.getTargetsFromCheckpoints(checkpoints);
  }

  private getTargetsForGroup(
    race: Race,
    groupMode: RaceGroupMode | null,
    groupId: string | null | undefined,
  ): any[] {
    if (groupMode && !groupMode.sameCourse && groupId) {
      const entry = groupMode.groups.find((g) => g.groupId === groupId);
      const fromSnap = this.getTargetsFromCheckpoints(
        entry?.courseSnapshot?.checkpoints as any[] | undefined,
      );
      if (fromSnap.length > 0) return fromSnap;
    }
    return this.getRaceTargets(race);
  }

  /**
   * Dynamic race result status from checkpoint progress.
   * FINISHED = every race target has a pass; DNS = never crossed start;
   * DNF = started but missing at least one mark when the race ended.
   */
  private deriveResultStatus(opts: {
    storedStatus: string;
    passedIndexes: Iterable<number>;
    targetCount: number;
    raceOver: boolean;
    committeeAccepted?: boolean;
  }): string {
    return deriveResultStatus(opts);
  }

  async getStandings(raceId: string, user?: SessionUser) {
    const race = await this.loadRace(raceId);
    if (!race.legId) throw new BadRequestException('Bu yarış bir ayağa bağlı değil.');

    const applications = await this.getLegApplications(race);
    const results = await this.resultsRepo.find({ where: { raceId } });
    const resultByApp = new Map(results.map((r) => [r.applicationId, r]));

    const passes = await this.checkpointPassRepo.find({
      where: { raceId },
      order: { checkpointIndex: 'DESC', passedAt: 'ASC' },
    });

    const bestPassByApp = new Map<string, CheckpointPass>();
    for (const p of passes) {
      const existing = bestPassByApp.get(p.applicationId);
      if (!existing || p.checkpointIndex > existing.checkpointIndex) {
        bestPassByApp.set(p.applicationId, p);
      }
    }

    const allPassesByApp = new Map<string, CheckpointPass[]>();
    for (const p of passes) {
      if (!allPassesByApp.has(p.applicationId)) allPassesByApp.set(p.applicationId, []);
      allPassesByApp.get(p.applicationId)!.push(p);
    }

    const raceStartedAt = race.raceState?.startedAt as string | undefined;
    const targets = this.getRaceTargets(race);
    const targetCount = targets.length;
    const raceOver =
      race.status === RaceStatusEnum.FINISHED || race.status === RaceStatusEnum.CANCELLED;

    const standings = applications.map((app) => {
      const best = bestPassByApp.get(app.id) ?? null;
      const appPasses = (allPassesByApp.get(app.id) ?? [])
        .sort((a, b) => a.checkpointIndex - b.checkpointIndex);
      const raceResult = resultByApp.get(app.id);
      const passed = passedIndexSet(appPasses);
      const missedCheckpoints = buildMissedCheckpoints(targets, passed);
      const dnfReason =
        raceResult?.dnfReason ||
        (missedCheckpoints.length > 0
          ? formatMissedCheckpointReason(missedCheckpoints.map((item) => item.label))
          : null);

      const elapsedNow = raceStartedAt
        ? Math.floor((Date.now() - new Date(raceStartedAt).getTime()) / 1000)
        : null;

      const maxCpIndex = best?.checkpointIndex ?? -1;
      const isFinished =
        allCheckpointsPassed(passed, targetCount) || Boolean(raceResult?.committeeAccepted);
      const storedStatus = String(raceResult?.status ?? app.status);
      const resultStatus = this.deriveResultStatus({
        storedStatus,
        passedIndexes: passed,
        targetCount,
        raceOver,
        committeeAccepted: Boolean(raceResult?.committeeAccepted),
      });

      const identity = resolveApplicationBoatIdentity(app);
      return {
        applicationId: app.id,
        sailNumber: identity.sailNumber,
        boatName: identity.boatName,
        competitorName: app.name,
        displayColor: app.boat?.displayColor ?? null,
        checkpointIndex: maxCpIndex,
        checkpointId: best?.checkpointId ?? null,
        elapsedSeconds: best?.elapsedSeconds ?? null,
        rank: best?.rank ?? null,
        elapsedNow,
        activeTargetIndex: firstUnpassedIndex(passed, targetCount),
        passes: appPasses.map((p) => {
          const target = targets[p.checkpointIndex];
          const checkpointKind = target?.kind || target?.type || null;
          return {
            checkpointIndex: p.checkpointIndex,
            checkpointId: p.checkpointId,
            checkpointKind,
            checkpointName: typeof target?.name === 'string' ? target.name : null,
            passedAt: p.passedAt.toISOString(),
            elapsedSeconds: p.elapsedSeconds,
            rank: p.rank,
            crossLat: p.crossLat ?? null,
            crossLng: p.crossLng ?? null,
            source: p.source ?? CHECKPOINT_PASS_SOURCE_GPS,
          };
        }),
        missedCheckpoints,
        dnfReason: resultStatus === ApplicationStatusEnum.DNF ? dnfReason : null,
        committeeAccepted: Boolean(raceResult?.committeeAccepted),
        status: resultStatus,
        storedStatus: raceResult?.status ?? app.status,
        finishPosition: raceResult?.finishPosition ?? null,
        finished: isFinished,
      };
    });

    const isPenalty = (status: string) =>
      status === ApplicationStatusEnum.DNS ||
      status === ApplicationStatusEnum.DNF ||
      status === ApplicationStatusEnum.DSQ ||
      status === 'NOT_STARTED';

    standings.sort((a, b) => {
      const aPen = isPenalty(String(a.status));
      const bPen = isPenalty(String(b.status));
      if (aPen !== bPen) return aPen ? 1 : -1;
      if (a.finished && b.finished) {
        if (a.elapsedSeconds != null && b.elapsedSeconds != null) {
          return a.elapsedSeconds - b.elapsedSeconds;
        }
      }
      if (a.finished !== b.finished) return a.finished ? -1 : 1;
      if (b.checkpointIndex !== a.checkpointIndex) return b.checkpointIndex - a.checkpointIndex;
      if (a.elapsedSeconds != null && b.elapsedSeconds != null) return a.elapsedSeconds - b.elapsedSeconds;
      return 0;
    });

    return { standings, raceStartedAt: raceStartedAt ?? null };
  }

  private formatElapsed(seconds: number): string {
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = Math.floor(seconds % 60);
    return h > 0
      ? `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
      : `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  private async finalizeRaceResults(
    raceId: string,
    opts: { notifyReferee?: boolean } = {},
  ): Promise<void> {
    const notifyReferee = opts.notifyReferee !== false;
    const race = await this.loadRace(raceId);
    if (!race.legId) return;

    const targets = this.getRaceTargets(race);
    if (targets.length === 0) return;

    const finishIndex = targets.length - 1;
    const targetCount = targets.length;

    const apps = await this.getLegApplications(race);
    if (apps.length === 0) return;

    const allPasses = await this.checkpointPassRepo.find({
      where: { raceId },
    });

    const passesByApp: Record<string, CheckpointPass[]> = {};
    for (const pass of allPasses) {
      if (!passesByApp[pass.applicationId]) {
        passesByApp[pass.applicationId] = [];
      }
      passesByApp[pass.applicationId].push(pass);
    }

    const existingResults = await this.resultsRepo.find({ where: { raceId } });
    const resultByApp = new Map(existingResults.map((r) => [r.applicationId, r]));

    const rankedApps = apps.map((app) => {
      const appPasses = passesByApp[app.id] || [];
      const passed = passedIndexSet(appPasses);
      const finishPass = appPasses.find((p) => p.checkpointIndex === finishIndex);
      const missed = buildMissedCheckpoints(targets, passed);

      let maxCpIndex = -1;
      let maxCpElapsed = 0;
      for (const p of appPasses) {
        if (p.checkpointIndex > maxCpIndex) {
          maxCpIndex = p.checkpointIndex;
          maxCpElapsed = p.elapsedSeconds ?? 0;
        }
      }

      const existing = resultByApp.get(app.id);
      const resultStatus = this.deriveResultStatus({
        storedStatus: String(existing?.status ?? app.status),
        passedIndexes: passed,
        targetCount,
        raceOver: true,
        committeeAccepted: Boolean(existing?.committeeAccepted),
      });
      const courseComplete = resultStatus === 'FINISHED';

      return {
        app,
        finished: courseComplete,
        finishElapsed: finishPass ? (finishPass.elapsedSeconds ?? Infinity) : Infinity,
        maxCpIndex,
        maxCpElapsed,
        resultStatus,
        missedCheckpointIndexes: missed.map((item) => item.index),
        dnfReason:
          resultStatus === ApplicationStatusEnum.DNF
            ? formatMissedCheckpointReason(missed.map((item) => item.label))
            : null,
        committeeAccepted: Boolean(existing?.committeeAccepted),
      };
    });

    rankedApps.sort((a, b) => {
      if (a.finished && b.finished) {
        return a.finishElapsed - b.finishElapsed;
      }
      if (a.finished) return -1;
      if (b.finished) return 1;

      if (a.maxCpIndex !== b.maxCpIndex) {
        return b.maxCpIndex - a.maxCpIndex;
      }

      if (a.maxCpIndex !== -1) {
        return a.maxCpElapsed - b.maxCpElapsed;
      }

      return a.app.id.localeCompare(b.app.id);
    });

    const fleetSize = apps.length;
    let finishPlace = 0;
    for (const item of rankedApps) {
      let result = resultByApp.get(item.app.id);
      if (!result) {
        result = this.resultsRepo.create({
          applicationId: item.app.id,
          raceId,
        });
      }
      result.fleetSize = fleetSize;

      if (item.resultStatus === 'FINISHED') {
        finishPlace += 1;
        result.status = RaceResultStatusEnum.FINISHED;
        result.finishPosition = finishPlace;
        result.missedCheckpointIndexes = null;
        result.dnfReason = null;
        result.committeeAccepted = item.committeeAccepted;
      } else if (item.resultStatus === ApplicationStatusEnum.DNS) {
        result.status = RaceResultStatusEnum.DNS;
        result.finishPosition = null;
        result.missedCheckpointIndexes = item.missedCheckpointIndexes;
        result.dnfReason = null;
        result.committeeAccepted = false;
        result.committeeAcceptedAt = null;
      } else if (item.resultStatus === ApplicationStatusEnum.DSQ) {
        result.status = RaceResultStatusEnum.DSQ;
        result.finishPosition = null;
        result.missedCheckpointIndexes = item.missedCheckpointIndexes;
        result.dnfReason = null;
      } else if (item.resultStatus === ApplicationStatusEnum.DNF) {
        result.status = RaceResultStatusEnum.DNF;
        result.finishPosition = null;
        result.missedCheckpointIndexes = item.missedCheckpointIndexes;
        result.dnfReason = item.dnfReason;
        result.committeeAccepted = false;
        result.committeeAcceptedAt = null;
      } else {
        result.status = RaceResultStatusEnum.PENDING;
        result.finishPosition = null;
        result.missedCheckpointIndexes = item.missedCheckpointIndexes;
        result.dnfReason = null;
      }

      await this.resultsRepo.save(result);
    }

    const ownerId = race.leg?.createdById ?? race.createdById;
    if (notifyReferee && ownerId) {
      const referee = await this.usersRepo.findOne({ where: { id: ownerId } });
      if (referee && referee.email) {
        this.sendResultsEmail(race, referee, rankedApps).catch((e) =>
          console.error('Sonuç maili gönderilemedi:', e),
        );
      }
    }
  }

  private async sendResultsEmail(race: Race, referee: User, rankedApps: any[]) {
    let html = `
    <div style="font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif; max-width: 650px; margin: 0 auto; background: #ffffff; border-radius: 12px; overflow: hidden; box-shadow: 0 8px 30px rgba(0,0,0,0.08); border: 1px solid #e2e8f0;">
      <!-- Header -->
      <div style="background: linear-gradient(135deg, #1e3a8a 0%, #3b82f6 100%); padding: 35px 20px; text-align: center;">
        <h1 style="color: #ffffff; margin: 0; font-size: 26px; font-weight: 700; letter-spacing: -0.5px;">⛵ ${race.title}</h1>
        <p style="color: #bfdbfe; margin: 10px 0 0 0; font-size: 16px; font-weight: 500;">Yarış Sonuçları</p>
      </div>
      
      <!-- Body -->
      <div style="padding: 35px 30px;">
        <p style="color: #334155; font-size: 16px; line-height: 1.6; margin-top: 0;">Sayın <strong>${referee.name || 'Hakem'}</strong>,</p>
        <p style="color: #475569; font-size: 15px; line-height: 1.6;">Yönetmekte olduğunuz yarış başarıyla sonlandırılmıştır. Tekne süreleri aşağıdadır:</p>

        <!-- Full Results Table -->
        <h3 style="color: #0f172a; font-size: 17px; margin: 30px 0 15px 0;">📋 Yarış Sonuçları</h3>
        <div style="border: 1px solid #e2e8f0; border-radius: 10px; overflow: hidden;">
          <table style="width: 100%; border-collapse: collapse; font-size: 14px; text-align: left;">
            <thead>
              <tr style="background-color: #f1f5f9; color: #475569;">
                <th style="padding: 14px 16px; font-weight: 600; border-bottom: 2px solid #e2e8f0;">Tekne</th>
                <th style="padding: 14px 16px; font-weight: 600; border-bottom: 2px solid #e2e8f0;">Yarışmacı</th>
                <th style="padding: 14px 16px; font-weight: 600; border-bottom: 2px solid #e2e8f0; text-align: right;">Süre / Durum</th>
              </tr>
            </thead>
            <tbody>
              ${rankedApps.map((item, index) => {
                const isEven = index % 2 === 0;
                const bg = isEven ? '#ffffff' : '#f8fafc';
                let timeOrStatus: string;
                if (item.finished) {
                  timeOrStatus = `<span style="color: #166534; font-weight: 600;">${this.formatElapsed(item.finishElapsed)}</span>`;
                } else if (item.resultStatus === ApplicationStatusEnum.DNS) {
                  timeOrStatus = `<span style="color: #b91c1c; font-weight: 600;">DNS</span>`;
                } else if (item.resultStatus === ApplicationStatusEnum.DNF) {
                  timeOrStatus = `<span style="color: #c2410c; font-weight: 600;">${item.dnfReason || 'DNF'}</span>`;
                } else if (item.resultStatus === ApplicationStatusEnum.DSQ) {
                  timeOrStatus = `<span style="color: #9d174d; font-weight: 600;">DSQ</span>`;
                } else {
                  timeOrStatus = `<span style="color: #dc2626; font-weight: 600;">${item.resultStatus || '—'}</span>`;
                }
                
                return `
                <tr style="background-color: ${bg}; border-bottom: 1px solid #e2e8f0;">
                  <td style="padding: 14px 16px; color: #475569;">${resolveApplicationBoatIdentity(item.app).boatName || '—'}</td>
                  <td style="padding: 14px 16px; color: #475569;">${item.app.name || '—'}</td>
                  <td style="padding: 14px 16px; text-align: right;">${timeOrStatus}</td>
                </tr>
                `;
              }).join('')}
            </tbody>
          </table>
        </div>
        
        <!-- Footer -->
        <div style="margin-top: 40px; padding-top: 25px; border-top: 1px solid #e2e8f0; text-align: center;">
          <p style="color: #94a3b8; font-size: 13px; margin: 0; line-height: 1.5;">Bu e-posta <strong>Themis Race Tracker</strong> sistemi tarafından otomatik olarak oluşturulmuştur. Lütfen bu mesaja yanıt vermeyiniz.</p>
        </div>
      </div>
    </div>
    `;

    await this.mailService.sendMail(
      referee.email,
      `${race.title} — Yarış Sonuçları`,
      'Yarış başarıyla tamamlandı. Lütfen e-postayı HTML destekleyen bir istemcide görüntüleyin.',
      html
    );
  }

  private formatElapsedClock(elapsedSeconds: number | null | undefined): string {
    if (elapsedSeconds == null) return '-';
    const hours = Math.floor(elapsedSeconds / 3600);
    const mins = Math.floor((elapsedSeconds % 3600) / 60);
    const secs = elapsedSeconds % 60;
    return `${hours > 0 ? String(hours).padStart(2, '0') + ':' : ''}${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }

  private formatPassTime(passedAt: Date | null | undefined): string {
    if (!passedAt) return '-';
    return new Intl.DateTimeFormat('tr-TR', {
      timeZone: 'Europe/Istanbul',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    }).format(new Date(passedAt));
  }

  private checkpointExportLabel(cp: any, index: number, finishIndex: number): string {
    const id = String(cp?.id || `CP${index + 1}`);
    const kind = String(cp?.kind || cp?.type || '').toLowerCase();
    if (kind === 'start' || index === 0) return `Start (${id})`;
    if (kind === 'finish' || index === finishIndex) return `Finish (${id})`;
    if (kind === 'gate') return `Kapı (${id})`;
    if (kind === 'buoy') return `Şamandıra (${id})`;
    return id;
  }

  private padExportMetaRow(label: string, timeLabel: string, columnCount: number): string[] {
    const row = [label, timeLabel];
    while (row.length < columnCount) {
      row.push('');
    }
    return row;
  }

  private buildResultsSheetForApps(opts: {
    race: Race;
    applications: RaceApplication[];
    results: RaceResult[];
    allPasses: CheckpointPass[];
    targets: any[];
    sheetLabel?: string;
    groupMode: RaceGroupMode | null;
  }): {
    sheetName: string;
    headers: string[];
    rows: string[][];
    metaRows: string[][];
    metaLastRow: string[];
  } {
    const { race, applications, results, allPasses, targets, groupMode } = opts;
    const resultByApp = new Map(results.map((r) => [r.applicationId, r]));
    const finishIndex = targets.length > 0 ? targets.length - 1 : -1;

    const checkpointHeaders = targets.flatMap((cp, index) => {
      const label = this.checkpointExportLabel(cp, index, finishIndex);
      return [
        `${label} - Geçiş Tarihi/Saati (Türkiye)`,
        `${label} - Yarış Başlangıcından İtibaren Geçen Süre`,
        `${label} - Geçiş Sırası`,
      ];
    });

    const headers = [
      'Sıra',
      'Grup',
      'Tekne Adı',
      'Yelken No',
      'Sınıf',
      'Yarışmacı',
      'Start (Türkiye)',
      'Durum',
      ...checkpointHeaders,
    ];

    const finishedAtRaw = race.raceState?.finishedAt;
    const metaRows: string[][] = [];
    if (groupMode && !groupMode.sameStart) {
      const groupIdsInSheet = new Set(
        applications.map((a) => a.groupId).filter(Boolean) as string[],
      );
      const groupsForMeta =
        groupIdsInSheet.size > 0
          ? groupMode.groups.filter((g) => groupIdsInSheet.has(g.groupId))
          : groupMode.groups;
      for (const g of groupsForMeta) {
        metaRows.push(
          this.padExportMetaRow(
            `Hakem Start — ${g.groupName}`,
            this.formatPassTime(g.startedAt ? new Date(g.startedAt) : null),
            headers.length,
          ),
        );
      }
      if (metaRows.length === 0) {
        const startedAtRaw = race.raceState?.startedAt;
        metaRows.push(
          this.padExportMetaRow(
            'Hakem Start',
            this.formatPassTime(startedAtRaw ? new Date(String(startedAtRaw)) : null),
            headers.length,
          ),
        );
      }
    } else {
      const startedAtRaw = race.raceState?.startedAt;
      metaRows.push(
        this.padExportMetaRow(
          'Hakem Start',
          this.formatPassTime(startedAtRaw ? new Date(String(startedAtRaw)) : null),
          headers.length,
        ),
      );
    }

    const metaLastRow = this.padExportMetaRow(
      'Hakem Finish',
      this.formatPassTime(finishedAtRaw ? new Date(String(finishedAtRaw)) : null),
      headers.length,
    );

    const appIdSet = new Set(applications.map((a) => a.id));
    const scopedPasses = allPasses.filter((p) => appIdSet.has(p.applicationId));

    const passesByApp = new Map<string, CheckpointPass[]>();
    for (const pass of scopedPasses) {
      const list = passesByApp.get(pass.applicationId) ?? [];
      list.push(pass);
      passesByApp.set(pass.applicationId, list);
    }

    const crossingRankByAppAndCheckpoint = new Map<string, number>();
    for (let checkpointIndex = 0; checkpointIndex < targets.length; checkpointIndex += 1) {
      const passesAtCheckpoint = scopedPasses
        .filter((pass) => pass.checkpointIndex === checkpointIndex)
        .sort((a, b) => {
          const timeDifference = a.passedAt.getTime() - b.passedAt.getTime();
          if (timeDifference !== 0) return timeDifference;
          const elapsedDifference = (a.elapsedSeconds ?? Infinity) - (b.elapsedSeconds ?? Infinity);
          if (elapsedDifference !== 0) return elapsedDifference;
          return a.applicationId.localeCompare(b.applicationId);
        });

      passesAtCheckpoint.forEach((pass, index) => {
        crossingRankByAppAndCheckpoint.set(
          `${pass.applicationId}:${checkpointIndex}`,
          index + 1,
        );
      });
    }

    const sortedApps = [...applications].sort((a, b) => {
      const ap = resultByApp.get(a.id)?.finishPosition;
      const bp = resultByApp.get(b.id)?.finishPosition;
      if (ap != null && bp != null) return ap - bp;
      if (ap != null) return -1;
      if (bp != null) return 1;
      return 0;
    });

    const rows = sortedApps.map((app) => {
      const appPasses = passesByApp.get(app.id) ?? [];
      const passByIndex = new Map(appPasses.map((p) => [p.checkpointIndex, p]));
      const raceResult = resultByApp.get(app.id);
      const passed = passedIndexSet(appPasses);
      const courseComplete =
        allCheckpointsPassed(passed, targets.length) || Boolean(raceResult?.committeeAccepted);

      const penaltyStatuses = [
        RaceResultStatusEnum.DNS,
        RaceResultStatusEnum.DNF,
        RaceResultStatusEnum.DSQ,
      ];
      let statusLabel: string;
      if (raceResult?.status === RaceResultStatusEnum.DNF) {
        statusLabel = formatExportStatusLabel({
          status: 'DNF',
          dnfReason: raceResult.dnfReason,
        });
      } else if (raceResult && penaltyStatuses.includes(raceResult.status as RaceResultStatusEnum)) {
        statusLabel = String(raceResult.status);
      } else if (courseComplete || raceResult?.status === RaceResultStatusEnum.FINISHED) {
        statusLabel = 'FINISHED';
      } else if (app.status === ApplicationStatusEnum.PENDING) {
        statusLabel = 'WFA';
      } else if (app.status === ApplicationStatusEnum.WITHDRAWN) {
        statusLabel = 'WITHDRAWN';
      } else {
        statusLabel = String(raceResult?.status || app.status || '—');
      }

      const checkpointCells = targets.flatMap((_cp, index) => {
        const pass = passByIndex.get(index);
        return formatCheckpointExportCells(
          pass,
          crossingRankByAppAndCheckpoint.get(`${app.id}:${index}`),
          {
            formatPassTime: (value) => this.formatPassTime(new Date(value)),
            formatElapsedClock: (seconds) => this.formatElapsedClock(seconds ?? null),
          },
        );
      });

      const identity = resolveApplicationBoatIdentity(app);
      const groupName =
        app.group?.name ||
        groupMode?.groups.find((g) => g.groupId === app.groupId)?.groupName ||
        (app.groupId ? 'Grup' : 'Grup yok');
      const startIso = resolveStartedAtForGroup(race.raceState, app.groupId);
      return [
        raceResult?.finishPosition != null ? String(raceResult.finishPosition) : '-',
        groupName,
        identity.boatName,
        identity.sailNumber,
        app.boat?.boatClass || '',
        app.name || '',
        this.formatPassTime(startIso ? new Date(startIso) : null),
        statusLabel,
        ...checkpointCells,
      ];
    });

    const rawName = opts.sheetLabel || 'Sonuçlar';
    const sheetName = String(rawName).replace(/[\\/*?:\[\]]/g, '_').slice(0, 31) || 'Sonuclar';

    return { sheetName, headers, rows, metaRows, metaLastRow };
  }

  private async buildRaceResultsExportData(id: string): Promise<{
    raceTitle: string;
    sheets: Array<{
      sheetName: string;
      headers: string[];
      rows: string[][];
      metaRows: string[][];
      metaLastRow: string[];
    }>;
  }> {
    const race = await this.loadRace(id);
    if (!race.legId) throw new BadRequestException('Bu yarış bir ayağa bağlı değil.');

    const applications = await this.getLegApplications(race);
    const results = await this.resultsRepo.find({ where: { raceId: id } });
    const allPasses = await this.checkpointPassRepo.find({
      where: { raceId: id },
    });
    const groupMode = readGroupMode(race.raceState);

    // Different courses per group → one sheet per group (plus ungrouped if any).
    if (groupMode && !groupMode.sameCourse) {
      const sheets = [];
      for (const g of groupMode.groups) {
        const apps = applications.filter((a) => a.groupId === g.groupId);
        if (apps.length === 0) continue;
        const targets = this.getTargetsForGroup(race, groupMode, g.groupId);
        sheets.push(
          this.buildResultsSheetForApps({
            race,
            applications: apps,
            results,
            allPasses,
            targets,
            sheetLabel: g.groupName || g.groupId,
            groupMode,
          }),
        );
      }
      const ungrouped = applications.filter(
        (a) => !a.groupId || !groupMode.groups.some((g) => g.groupId === a.groupId),
      );
      if (ungrouped.length > 0) {
        sheets.push(
          this.buildResultsSheetForApps({
            race,
            applications: ungrouped,
            results,
            allPasses,
            targets: this.getRaceTargets(race),
            sheetLabel: 'Grup yok',
            groupMode,
          }),
        );
      }
      if (sheets.length === 0) {
        sheets.push(
          this.buildResultsSheetForApps({
            race,
            applications,
            results,
            allPasses,
            targets: this.getRaceTargets(race),
            groupMode,
          }),
        );
      }
      return { raceTitle: race.title || 'race', sheets };
    }

    const sheet = this.buildResultsSheetForApps({
      race,
      applications,
      results,
      allPasses,
      targets: this.getRaceTargets(race),
      groupMode,
    });
    return { raceTitle: race.title || 'race', sheets: [sheet] };
  }

  private sanitizeExportFilename(title: string): string {
    const ascii = String(title || 'race')
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-zA-Z0-9._-]+/g, '_')
      .replace(/_+/g, '_')
      .replace(/^_|_$/g, '');
    return ascii || 'race';
  }

  async exportRaceResults(
    id: string,
    format: RaceResultsExportFormat = 'csv',
  ): Promise<RaceResultsExportFile> {
    const { raceTitle, sheets } = await this.buildRaceResultsExportData(id);
    const baseName = this.sanitizeExportFilename(raceTitle);

    if (format === 'xlsx') {
      const workbook = new ExcelJS.Workbook();
      workbook.creator = 'Sailing Race Tracker';
      workbook.created = new Date();

      for (const sheetData of sheets) {
        const sheet = workbook.addWorksheet(sheetData.sheetName);
        for (const metaRow of sheetData.metaRows) {
          sheet.addRow(metaRow);
        }
        const headerRowIndex = sheetData.metaRows.length + 1;
        sheet.addRow(sheetData.headers);
        for (const row of sheetData.rows) {
          sheet.addRow(row);
        }
        sheet.addRow(sheetData.metaLastRow);
        const dataEndRowIndex = headerRowIndex + sheetData.rows.length;
        const headerRow = sheet.getRow(headerRowIndex);
        headerRow.font = { bold: true };
        headerRow.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
        headerRow.height = 45;
        headerRow.fill = {
          type: 'pattern',
          pattern: 'solid',
          fgColor: { argb: 'FFE2E8F0' },
        };
        sheet.views = [{ state: 'frozen', ySplit: headerRowIndex }];
        sheet.autoFilter = {
          from: { row: headerRowIndex, column: 1 },
          to: {
            row: Math.max(dataEndRowIndex, headerRowIndex),
            column: sheetData.headers.length,
          },
        };
        sheetData.headers.forEach((_, colIndex) => {
          const column = sheet.getColumn(colIndex + 1);
          let max = String(sheetData.headers[colIndex] || '').length;
          for (const metaRow of sheetData.metaRows) {
            max = Math.max(max, String(metaRow[colIndex] ?? '').length);
          }
          max = Math.max(max, String(sheetData.metaLastRow[colIndex] ?? '').length);
          for (const row of sheetData.rows) {
            max = Math.max(max, String(row[colIndex] ?? '').length);
          }
          column.width = Math.min(Math.max(max + 2, 10), 36);
        });
      }

      const buffer = Buffer.from(await workbook.xlsx.writeBuffer());
      return {
        format: 'xlsx',
        filename: `${baseName}_results.xlsx`,
        contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        body: buffer,
      };
    }

    const escapeCsv = (value: string) => `"${String(value).replace(/"/g, '""')}"`;
    const primary = sheets[0];
    const csvLines = [
      ...primary.metaRows.map((metaRow) => metaRow.map(escapeCsv).join(';')),
      primary.headers.map(escapeCsv).join(';'),
      ...primary.rows.map((row) => row.map(escapeCsv).join(';')),
      primary.metaLastRow.map(escapeCsv).join(';'),
    ];
    for (let i = 1; i < sheets.length; i += 1) {
      const extra = sheets[i];
      csvLines.push('');
      csvLines.push(escapeCsv(`--- ${extra.sheetName} ---`));
      for (const metaRow of extra.metaRows) {
        csvLines.push(metaRow.map(escapeCsv).join(';'));
      }
      csvLines.push(extra.headers.map(escapeCsv).join(';'));
      for (const row of extra.rows) {
        csvLines.push(row.map(escapeCsv).join(';'));
      }
      csvLines.push(extra.metaLastRow.map(escapeCsv).join(';'));
    }
    const csv = '\uFEFF' + csvLines.join('\n');
    return {
      format: 'csv',
      filename: `${baseName}_results.csv`,
      contentType: 'text/csv; charset=UTF-8',
      body: Buffer.from(csv, 'utf8'),
    };
  }

  async getPlaybackData(raceId: string) {
    const race = await this.racesRepo.findOne({ where: { id: raceId } });
    if (!race) throw new NotFoundException('Yarış bulunamadı');
    if (!race.legId) throw new BadRequestException('Bu yarış bir ayağa bağlı değil.');

    const trackPoints = await this.trackPointsRepo.find({
      where: { raceId },
      order: { recordedAt: 'ASC' },
      select: ['boatId', 'lat', 'lng', 'heading', 'speed', 'recordedAt'],
    });

    const boatIds = [
      ...new Set(trackPoints.map((tp) => tp.boatId).filter(Boolean)),
    ];

    // Prefer leg applications; also pull apps linked to GPS boats (covers orphaned leg_id rows)
    const applicationsByLeg = await this.applicationsRepo.find({
      where: { legId: race.legId },
      relations: ['group'],
    });
    const applicationsByBoat =
      boatIds.length > 0
        ? await this.applicationsRepo.find({
            where: { boatId: In(boatIds) },
            relations: ['group'],
          })
        : [];

    const applicationsMap = new Map<string, RaceApplication>();
    const appsForRace = await overlayRaceGroups(this.applicationsRepo.manager, race, [
      ...applicationsByLeg,
      ...applicationsByBoat,
    ]);
    for (const app of appsForRace) {
      applicationsMap.set(app.id, app);
    }
    const applications = [...applicationsMap.values()];

    const boats =
      boatIds.length > 0
        ? await this.boatsRepo.find({
            where: [{ id: In(boatIds) }, { raceId }],
            select: ['id', 'name', 'sailNumber', 'applicationId', 'displayColor'],
          })
        : await this.boatsRepo.find({
            where: { raceId },
            select: ['id', 'name', 'sailNumber', 'applicationId', 'displayColor'],
          });

    // Ensure every tracked boat has an application-shaped entry for the frontend matcher
    const appByBoatId = new Map(
      applications.filter((a) => a.boatId).map((a) => [a.boatId as string, a]),
    );
    for (const boat of boats) {
      if (!appByBoatId.has(boat.id)) {
        applications.push({
          id: boat.applicationId || boat.id,
          boatId: boat.id,
          boatName: boat.name || '',
          sailNumber: boat.sailNumber || '',
        } as RaceApplication);
        appByBoatId.set(boat.id, applications[applications.length - 1]);
      } else {
        const app = appByBoatId.get(boat.id)!;
        // Always prefer live boat identity so TUR / name renames stay consistent in playback.
        if (boat.name) app.boatName = boat.name;
        if (boat.sailNumber) app.sailNumber = boat.sailNumber;
      }
    }

    const startPasses = await this.checkpointPassRepo.find({
      where: { raceId, checkpointIndex: 0 },
      select: ['applicationId', 'passedAt'],
    });

    const startTimes: Record<string, number> = {};
    const boatByAppId = new Map(
      boats
        .filter((b) => b.applicationId)
        .map((b) => [b.applicationId as string, b.id]),
    );
    startPasses.forEach((p) => {
      const app = applications.find((a) => a.id === p.applicationId);
      const boatId = app?.boatId || boatByAppId.get(p.applicationId);
      if (boatId) {
        startTimes[boatId] = p.passedAt.getTime();
      }
    });

    const raceState = (race.raceState ?? {}) as Record<string, unknown>;
    const startedAtIso = typeof raceState.startedAt === 'string' ? raceState.startedAt : null;
    const finishedAtIso = typeof raceState.finishedAt === 'string' ? raceState.finishedAt : null;
    const durationSeconds =
      typeof raceState.durationSeconds === 'number' ? raceState.durationSeconds : null;

    return {
      trackPoints,
      applications: applications.map((a) => ({
        id: a.id,
        boatId: a.boatId,
        boatName: a.boatName,
        sailNumber: a.sailNumber,
        groupId: a.groupId ?? null,
        groupName: a.group?.name ?? null,
      })),
      boats: boats.map((b) => ({
        id: b.id,
        name: b.name,
        sailNumber: b.sailNumber,
        applicationId: b.applicationId,
        displayColor: b.displayColor,
      })),
      startTimes,
      raceTiming: {
        startedAt: startedAtIso,
        finishedAt: finishedAtIso,
        durationSeconds,
      },
    };
  }

  async getPublicLiveTrails(raceId: string) {
    const race = await this.loadRace(raceId);
    if (
      race.status !== RaceStatusEnum.OPEN &&
      race.status !== RaceStatusEnum.IN_PROGRESS &&
      race.status !== RaceStatusEnum.FINISHED
    ) {
      throw new NotFoundException('Yarış bulunamadı');
    }
    return this.getLiveTrails(raceId);
  }

  async getLiveTrails(raceId: string, user?: SessionUser) {
    const race = await this.loadRace(raceId);
    if (!race.legId) throw new BadRequestException('Bu yarış bir ayağa bağlı değil.');
    if (user) this.assertCanManageRace(race, user);

    const applications = await this.applicationsRepo.find({
      where: {
        legId: race.legId,
        status: In([ApplicationStatusEnum.APPROVED, ApplicationStatusEnum.CHECKED_IN]),
      },
      select: ['id', 'boatId'],
    });

    const startPasses = await this.checkpointPassRepo.find({
      where: { raceId, checkpointIndex: 0 },
      select: ['applicationId', 'passedAt'],
    });

    const startTimes: Record<string, number> = {};
    startPasses.forEach((p) => {
      const app = applications.find((a) => a.id === p.applicationId);
      if (app?.boatId) {
        startTimes[app.boatId] = p.passedAt.getTime();
      }
    });

    const boatIdsWithStart = Object.keys(startTimes);
    if (boatIdsWithStart.length === 0) {
      return {};
    }

    const trackPoints = await this.trackPointsRepo.find({
      where: { raceId, boatId: In(boatIdsWithStart) },
      order: { recordedAt: 'ASC' },
      select: ['boatId', 'lat', 'lng', 'recordedAt'],
    });

    const trails: Record<string, [number, number][]> = {};

    trackPoints.forEach(tp => {
      const startTime = startTimes[tp.boatId];
      if (startTime && tp.recordedAt.getTime() >= startTime) {
        if (!trails[tp.boatId]) {
          trails[tp.boatId] = [];
        }
        trails[tp.boatId].push([tp.lng, tp.lat]);
      }
    });

    return trails;
  }
}
