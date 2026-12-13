import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { RaceApplication } from '../entities/race-application.entity';
import { Race } from '../entities/race.entity';
import { Boat } from '../entities/boat.entity';
import { ApplicationStatusEnum, RaceStatusEnum, UserRoleEnum } from '../common/constants';
import { SessionUser } from '../common/decorators';
import { TrackPointsService } from '../track-points/track-points.service';
import { resolveApplicationBoatIdentity } from '../common/utils/boat-identity';
import { countedApplicationWhere } from '../common/utils/active-applications';
import { resolveCourseIdForGroup } from '../common/utils/race-group-mode';
import { effectiveGroupId, overlayRaceGroups } from '../common/utils/race-group-overrides';
import { stableFleetColor } from '../common/utils/stable-fleet-color';

const PUBLIC_WATCH_STATUSES = new Set<RaceStatusEnum>([
  RaceStatusEnum.OPEN,
  RaceStatusEnum.IN_PROGRESS,
  RaceStatusEnum.FINISHED,
]);

@Injectable()
export class RaceFleetService {
  constructor(
    @InjectRepository(RaceApplication)
    private readonly applicationsRepo: Repository<RaceApplication>,
    @InjectRepository(Race)
    private readonly racesRepo: Repository<Race>,
    @InjectRepository(Boat)
    private readonly boatsRepo: Repository<Boat>,
    private readonly trackPointsService: TrackPointsService,
  ) {}

  private serializeApplication(
    app: RaceApplication,
    extras?: { trophyId?: string | null },
  ) {
    const identity = resolveApplicationBoatIdentity(app);
    return {
      id: app.id,
      legId: app.legId,
      trophyId: extras?.trophyId ?? app.leg?.trophyId ?? null,
      name: app.name,
      email: app.email,
      phone: app.phone,
      boatName: identity.boatName,
      sailNumber: identity.sailNumber,
      club: app.club,
      notes: app.notes,
      status: app.status,
      boatId: app.boatId,
      groupId: app.groupId ?? null,
      groupName: app.group?.name ?? null,
      userId: app.userId,
      checkedInAt: app.checkedInAt?.toISOString() ?? null,
      finishPosition: null as number | null,
      fleetSize: null as number | null,
      createdAt: app.createdAt.toISOString(),
    };
  }

  private serializeBoat(boat: Boat) {
    return {
      id: boat.id,
      name: boat.name,
      status: boat.status,
      userId: boat.userId,
      courseId: boat.courseId,
      raceId: boat.raceId,
      applicationId: boat.applicationId,
      sailNumber: boat.sailNumber,
      displayColor: boat.displayColor,
      competitorName: boat.competitorName,
      createdAt: boat.createdAt.toISOString(),
      updatedAt: boat.updatedAt.toISOString(),
    };
  }

  private assertCanManageRace(race: Race, user: SessionUser) {
    if (
      user.role === UserRoleEnum.COMMITTEE &&
      race.leg?.assignedCommitteeId !== user.sub
    ) {
      throw new ForbiddenException('Bu yarış size atanmamış.');
    }
    if (
      user.role === UserRoleEnum.ADMIN &&
      (race.leg?.createdById ?? race.createdById) !== user.sub
    ) {
      throw new ForbiddenException('Bu yarış size ait değil.');
    }
  }

  private async loadRaceWithLeg(raceId: string) {
    const race = await this.racesRepo.findOne({
      where: { id: raceId },
      relations: ['leg'],
    });
    if (!race) throw new NotFoundException('Yarış bulunamadı');
    if (!race.legId) throw new BadRequestException('Bu yarış bir ayağa bağlı değil.');
    return race;
  }

  /** İzleyici sayfası: giriş gerekmez. E-posta, telefon ve cihaz kimliği dönmez. */
  async getPublicCompetitors(raceId: string) {
    const race = await this.racesRepo.findOne({ where: { id: raceId } });
    if (!race || !PUBLIC_WATCH_STATUSES.has(race.status)) {
      throw new NotFoundException('Yarış bulunamadı');
    }
    if (!race.legId) throw new BadRequestException('Bu yarış bir ayağa bağlı değil.');

    const applications = await overlayRaceGroups(
      this.applicationsRepo.manager,
      race,
      await this.applicationsRepo.find({
        where: countedApplicationWhere(race.legId),
        relations: ['boat', 'group'],
        order: { createdAt: 'ASC' },
      }),
    );

    const latestByBoat = await this.trackPointsService.findLatestByRace(raceId);

    return {
      competitors: applications.map((app) => {
        const boat = app.boat ?? null;
        const raw = app.boatId ? latestByBoat.get(app.boatId) ?? null : null;
        const identity = resolveApplicationBoatIdentity(app);
        const colorKey = boat?.id || app.boatId || app.id;
        const position = raw
          ? {
              lat: raw.lat,
              lng: raw.lng,
              heading: raw.heading,
              speed: raw.speed,
              recordedAt: raw.recordedAt,
            }
          : null;
        return {
          application: {
            id: app.id,
            status: app.status,
            boatName: identity.boatName,
            sailNumber: identity.sailNumber,
            boatId: app.boatId,
            groupId: app.groupId ?? null,
            groupName: app.group?.name ?? null,
          },
          boat: boat
            ? {
                id: boat.id,
                name: boat.name,
                sailNumber: boat.sailNumber,
                displayColor: boat.displayColor,
              }
            : null,
          position,
          displayColor: boat?.displayColor ?? stableFleetColor(colorKey),
        };
      }),
    };
  }

  async getCompetitors(raceId: string, user: SessionUser) {
    const race = await this.loadRaceWithLeg(raceId);
    this.assertCanManageRace(race, user);

    const applications = await overlayRaceGroups(
      this.applicationsRepo.manager,
      race,
      await this.applicationsRepo.find({
        where: countedApplicationWhere(race.legId!),
        relations: ['boat', 'group'],
        order: { createdAt: 'ASC' },
      }),
    );

    const latestByBoat = await this.trackPointsService.findLatestByRace(raceId);

    const trophyId = race.leg?.trophyId ?? null;
    return {
      competitors: applications.map((app) => {
        const boat = app.boat ? this.serializeBoat(app.boat) : null;
        const position = app.boatId ? latestByBoat.get(app.boatId) ?? null : null;
        const colorKey = boat?.id || app.boatId || app.id;
        return {
          application: this.serializeApplication(app, { trophyId }),
          boat,
          position,
          displayColor: boat?.displayColor ?? stableFleetColor(colorKey),
        };
      }),
    };
  }

  async checkIn(raceId: string, applicationId: string, user: SessionUser) {
    const race = await this.loadRaceWithLeg(raceId);
    this.assertCanManageRace(race, user);

    const app = await this.applicationsRepo.findOne({
      where: { id: applicationId, legId: race.legId! },
      relations: ['boat', 'group'],
    });
    if (!app) throw new NotFoundException('Başvuru bulunamadı');

    if (app.status !== ApplicationStatusEnum.APPROVED && app.status !== ApplicationStatusEnum.CHECKED_IN) {
      throw new BadRequestException('Yarışa dahil olmak için başvurunun onaylanmış olması gerekir');
    }

    let boat = app.boat;
    if (!boat && app.boatId) {
      boat = await this.boatsRepo.findOne({
        where: { id: app.boatId, isActive: true },
      });
    }
    if (!boat || boat.isActive === false) {
      throw new BadRequestException(
        'Başvuruya bağlı tekne yok veya silinmiş. Sistem otomatik tekne oluşturmaz.',
      );
    }

    boat.applicationId = app.id;
    boat.raceId = raceId;
    boat.courseId = resolveCourseIdForGroup(race, effectiveGroupId(race, app));
    boat.status = 'registered';
    if (!boat.displayColor) {
      boat.displayColor = stableFleetColor(boat.id || app.id);
    }
    if (!boat.userId && app.userId) {
      boat.userId = app.userId;
    }
    await this.boatsRepo.save(boat);

    app.boatId = boat.id;
    app.boatName = boat.name;
    app.sailNumber = boat.sailNumber ?? '';
    app.checkedInAt = new Date();
    await this.applicationsRepo.save(app);

    const saved = await this.applicationsRepo.findOne({
      where: { id: app.id },
      relations: ['boat', 'group'],
    });

    const [savedForRace] = await overlayRaceGroups(this.applicationsRepo.manager, race, [saved!]);
    return {
      application: this.serializeApplication(savedForRace, {
        trophyId: race.leg?.trophyId ?? null,
      }),
      boat: this.serializeBoat(saved!.boat!),
    };
  }
}
