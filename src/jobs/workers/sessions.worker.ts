import { Injectable, Logger } from '@nestjs/common';
import { Availability, Course, Program, Session } from '@prisma/client';

import { CourseCodeValidationPipe } from '@/common/pipes/models/course/course-code-validation-pipe';
import { AvailabilityUtil } from '@/common/utils/course-instance/courseInstanceUtil';
import { parsePrerequisiteString } from '@/common/utils/prerequisite/prerequisiteUtil';
import { getTrimesterIndexBySession } from '@/common/utils/session/sessionUtil';
import { getHorairePdfUrl } from '@/common/utils/url/url-constants';
import { HoraireCoursService } from '@/common/website-helper/pdf/pdf-parser/horaire/horaire-cours.service';
import { IHoraireCours } from '@/common/website-helper/pdf/pdf-parser/horaire/horaire-cours.types';

import { CourseService } from '../../course/course.service';
import { CourseInstanceService } from '../../course-instance/course-instance.service';
import { PrerequisiteService } from '../../prerequisite/prerequisite.service';
import {
  seedProgramHorairePdfParserFlags,
  seedUmbrellaPrograms,
  UQAM_PROGRAM_CODE
} from '../../prisma/programs.seeder';
import { horairePdfProgramsForProgramCourseSync } from '../../prisma/seeds/data/programs-to-seed.json';
import { ProgramService } from '../../program/program.service';
import { ProgramCourseService } from '../../program-course/program-course.service';
import { ProgramCourseWithPrerequisites } from '../../program-course/types/program-course.types';
import { SessionService } from '../../session/session.service';

@Injectable()
export class SessionsJobService {
  private readonly logger = new Logger(SessionsJobService.name);

  private unstructuredPrerequisitesUpdated = 0;
  private prerequisitesAdded = 0;
  private prerequisitesDeleted = 0;

  constructor(
    private readonly sessionService: SessionService,
    private readonly programService: ProgramService,
    private readonly horaireCoursService: HoraireCoursService,
    private readonly courseService: CourseService,
    private readonly programCourseService: ProgramCourseService,
    private readonly prerequisiteService: PrerequisiteService,
    private readonly courseCodeValidationPipe: CourseCodeValidationPipe,
    private readonly courseInstanceService: CourseInstanceService
  ) {}

  /**
   * Main method to process prerequisites, using the current session data in Horaire-cours PDF.
   */
  public async processSessions(): Promise<void> {
    this.logger.log('Starting processSessions job.');

    try {
      // Seed programs with horaireParsablePdf = true
      await seedProgramHorairePdfParserFlags();
      await seedUmbrellaPrograms();

      const currentSession =
        await this.sessionService.getOrCreateCurrentSession();
      this.logger.log(
        `Current session: Year ${currentSession.year}, Trimester ${currentSession.trimester}`
      );

      const eligiblePrograms =
        await this.programService.getProgramsByHoraireParsablePDF();
      this.logger.log(
        `Found ${eligiblePrograms.length} programs with horaireParsablePdf = true.`
      );

      for (const program of eligiblePrograms) {
        await this.processProgram(currentSession, program); // NOSONAR: process programs sequentially to bound memory and remote requests
      }

      // Log total counts
      this.logger.log(
        `Total unstructured prerequisites updated: ${this.unstructuredPrerequisitesUpdated}`
      );
      this.logger.log(`Total prerequisites added: ${this.prerequisitesAdded}`);
      this.logger.log(
        `Total prerequisites deleted: ${this.prerequisitesDeleted}`
      );
    } catch (error) {
      this.logger.error('Error in processSessions job:', error);
    }
  }

  private async processProgram(
    session: Session,
    program: Program
  ): Promise<void> {
    const { code: programCode } = program;
    const missingProgramCourseIds = new Set<number>();
    this.logger.log(`Processing program: ${programCode}`);

    if (!programCode) {
      throw new Error(
        `Program code is null for program: ${JSON.stringify(program)}`
      );
    }

    try {
      // a. Generate Horaire PDF URL
      const horairePdfUrl = getHorairePdfUrl(
        `${session.year}${getTrimesterIndexBySession(session.trimester)}`,
        programCode
      );

      // b. Fetch and parse Horaire PDF
      const parsedCourses =
        await this.horaireCoursService.parsePdfFromUrl(horairePdfUrl);
      this.logger.log(
        `Parsed ${parsedCourses.length} courses for program ${programCode}.`
      );

      if (horairePdfProgramsForProgramCourseSync.includes(programCode)) {
        const courses = await this.courseService.getCoursesByCodes(
          parsedCourses.map((course) => course.code)
        );
        await this.programCourseService.addProgramCourseLinks(
          program.id,
          courses.map((course) => course.id)
        );
      }

      // c. Handle parsed data
      await this.handleParsedCourses(
        program,
        parsedCourses,
        missingProgramCourseIds
      );
      // Only this PDF's contribution is replaced. Other sources remain intact.
      if (program.code === UQAM_PROGRAM_CODE) {
        await this.reconcileUqamSchedule(session, program, parsedCourses);
      }
      this.logMissingProgramCourses(program, missingProgramCourseIds);
      this.logger.log(`Saved parsed courses for program ${programCode}.`);
    } catch (error) {
      if (error instanceof Error) {
        this.logger.warn(
          `Error processing program code "${programCode}"`,
          error
        );
      } else {
        this.logger.warn(
          `Error processing program code "${programCode}": ${String(error)}`
        );
      }
    }
  }

  private async handleParsedCourses(
    program: Program,
    courses: IHoraireCours[],
    missingProgramCourseIds: Set<number>
  ): Promise<void> {
    for (const course of courses) {
      await this.processPrerequisites(course, program, missingProgramCourseIds); // NOSONAR: sequential writes bound database load
    }
  }

  private async processPrerequisites(
    coursePdf: IHoraireCours,
    program: Program,
    missingProgramCourseIds: Set<number>
  ): Promise<void> {
    const existingCourse = await this.getExistingCourse(coursePdf.code);
    if (!existingCourse) {
      return;
    }

    const programCourse = await this.getProgramCourseWithPrerequisites(
      existingCourse.id,
      program,
      missingProgramCourseIds
    );
    if (!programCourse) {
      return;
    }

    const parsedPrerequisites = this.parsePrerequisites(coursePdf);

    // a. Update unstructured prerequisite if changed
    await this.updateUnstructuredPrerequisiteIfChanged(
      programCourse,
      coursePdf.prerequisites
    );

    // If no valid parsed prerequisites exist, delete all existing prerequisites and return.
    if (!parsedPrerequisites) {
      await this.deleteAllPrerequisites(program.id, existingCourse.id);
      return;
    }

    // b. Delete unmatched prerequisites
    await this.deleteUnmatchedPrerequisites(
      program,
      existingCourse,
      programCourse,
      parsedPrerequisites
    );

    // c. Add new prerequisites if they don’t already exist
    await this.addNewPrerequisites(program, programCourse, parsedPrerequisites);
  }

  private async getExistingCourse(courseCode: string) {
    const existingCourse = await this.courseService.getCourseByCode(courseCode);
    if (!existingCourse) {
      this.logger.error(`Course not found in database: ${courseCode}`);
    }
    return existingCourse;
  }

  private async getProgramCourseWithPrerequisites(
    courseId: number,
    program: Program,
    missingProgramCourseIds: Set<number>
  ): Promise<ProgramCourseWithPrerequisites | null> {
    const programCourse =
      await this.programCourseService.getProgramCourseWithPrerequisites({
        courseId_programId: {
          courseId,
          programId: program.id
        }
      });
    if (programCourse) {
      return programCourse;
    }
    // Agreement schedules list every course of the umbrella program, so a
    // missing link means a new offering rather than a data error.
    if (program.code === UQAM_PROGRAM_CODE) {
      await this.programCourseService.createProgramCourse({
        program: { connect: { id: program.id } },
        course: { connect: { id: courseId } }
      });
      return this.programCourseService.getProgramCourseWithPrerequisites({
        courseId_programId: {
          courseId,
          programId: program.id
        }
      });
    }
    missingProgramCourseIds.add(courseId);
    return null;
  }

  private async reconcileUqamSchedule(
    session: Session,
    program: Program,
    parsedCourses: IHoraireCours[]
  ): Promise<void> {
    const courses = await this.courseService.getCoursesByCodes(
      parsedCourses.map((course) => course.code)
    );
    const offerings = parsedCourses.flatMap((row) => {
      const course = courses.find((entry) => entry.code === row.code);
      const availability = this.availabilityFromSchedule(row.groups);
      if (!course) {
        this.logger.warn(
          `Cannot reconcile UQAM course ${row.code}: missing catalog entry. Existing availability preserved.`
        );
        return [];
      }
      if (!availability.length) {
        this.logger.warn(
          `Cannot infer availability for UQAM course ${row.code}: no parseable meeting times. Existing availability preserved.`
        );
        return [];
      }
      return [{ courseId: course.id, availability }];
    });
    if (offerings.length) {
      await this.courseInstanceService.updateCourseInstances([
        { session, offerings }
      ]);
    }
  }

  private availabilityFromSchedule(
    groups: IHoraireCours['groups']
  ): Availability[] {
    // parsePdfFromUrl returns serialized courses, so groups arrive as plain
    // objects even though the interface declares a Map.
    const groupList =
      groups instanceof Map
        ? [...groups.values()]
        : Object.values(
            (groups ?? {}) as Record<
              string,
              { periods?: Array<{ time?: string }> }
            >
          );
    const availability = new Set<Availability>();
    for (const group of groupList) {
      for (const period of group?.periods ?? []) {
        const parsed = period?.time
          ? AvailabilityUtil.parseAvailabilityFromTime(period.time)
          : null;
        if (parsed) {
          availability.add(parsed);
        }
      }
    }
    return [...availability];
  }

  private logMissingProgramCourses(
    program: Program,
    missingProgramCourseIds: Set<number>
  ): void {
    if (missingProgramCourseIds.size === 0) {
      return;
    }

    const missingCourseIds = [...missingProgramCourseIds].join(', ');
    this.logger.warn(
      `For program ${program.code} (id: ${program.id}), ProgramCourse not found for courseIds: [${missingCourseIds}]`
    );
  }

  private parsePrerequisites(coursePdf: IHoraireCours): string[] | null {
    const parsedPrerequisites = parsePrerequisiteString(
      coursePdf.prerequisites,
      this.courseCodeValidationPipe
    );

    this.logger.debug(
      `Unstructured prerequisites for course ${coursePdf.code}: "${coursePdf.prerequisites}"`
    );

    return parsedPrerequisites;
  }

  private async updateUnstructuredPrerequisiteIfChanged(
    programCourse: ProgramCourseWithPrerequisites,
    newUnstructuredPrerequisite: string | null
  ) {
    const updatedUnstructPrereqCount =
      await this.prerequisiteService.updateUnstructuredPrerequisite(
        programCourse,
        newUnstructuredPrerequisite
      );
    this.unstructuredPrerequisitesUpdated += updatedUnstructPrereqCount;
  }

  private async deleteAllPrerequisites(programId: number, courseId: number) {
    const wasDeletedCount =
      await this.prerequisiteService.deletePrerequisitesForProgramCourse(
        programId,
        courseId
      );

    if (wasDeletedCount) {
      this.prerequisitesDeleted += wasDeletedCount;
    }
  }

  private async deleteUnmatchedPrerequisites(
    program: Program,
    existingCourse: Course,
    programCourse: ProgramCourseWithPrerequisites,
    parsedPrerequisites: string[]
  ) {
    const existingPrerequisites =
      programCourse.prerequisites?.map((p) => p.prerequisite.course.code) ?? [];
    const prerequisitesToDelete = existingPrerequisites.filter(
      (code) => !parsedPrerequisites.includes(code)
    );

    for (const prerequisiteCode of prerequisitesToDelete) {
      const prerequisiteCourse =
        await this.courseService.getCourseByCode(prerequisiteCode); // NOSONAR: sequential reads bound database load
      if (!prerequisiteCourse) {
        this.logger.error(`Prerequisite course not found: ${prerequisiteCode}`);
        continue;
      }

      const wasDeletedCount =
        await this.prerequisiteService.deletePrerequisiteForProgramCourse(
          program.id,
          existingCourse.id,
          prerequisiteCourse.id
        );

      if (wasDeletedCount) {
        this.prerequisitesDeleted += wasDeletedCount;
      }
    }
  }

  private async addNewPrerequisites(
    program: Program,
    programCourse: ProgramCourseWithPrerequisites,
    parsedPrerequisites: string[]
  ) {
    for (const prerequisiteCode of parsedPrerequisites) {
      const wasAdded =
        await this.prerequisiteService.addPrerequisiteIfNotExists(
          programCourse,
          prerequisiteCode,
          program
        );
      if (wasAdded) {
        this.prerequisitesAdded += 1;
      }
    }
  }
}
