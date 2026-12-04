
# <p align="center">PlanifETS Backend</p>

<p align="center">
  <img src="https://github.com/ApplETS/planifETS-backend/actions/workflows/ci.yml/badge.svg" alt="CI Status" style="height: 20px; margin-right: 5px;">
  <img src="https://github.com/ApplETS/planifETS-backend/actions/workflows/cd.yml/badge.svg" alt="CD Status" style="height: 20px; margin-right: 5px;">
  <a href="https://argocd.etsmtl.club/applications/planifets-shared" target="_blank">
    <img src="https://argocd.etsmtl.club/api/badge?name=planifets-shared&amp;showAppName=true" alt="Argo CD Status" style="height: 20px; margin-right: 5px;">
  </a>
</p>

> _Session planner for students at the École de technologie supérieure_

This backend provides an API to support academic session planning at ÉTS.

It fetches and synchronizes course and program data directly from ÉTS servers, giving students up-to-date information for planning their academic paths.

You can find the frontend repo [here](https://github.com/ApplETS/planifETS-frontend).

## 🚀 Technologies used

- [NestJS](https://docs.nestjs.com/)
- [Prisma](https://www.prisma.io/nestjs)
- [PostgreSQL](https://www.postgresql.org/) (version 16+)
- [Qdrant](https://qdrant.tech/)
- [Docker](https://www.docker.com/)


## 🛠️ Onboarding

For local setup instructions, see [docs/onboarding.md](docs/onboarding.md).

Project documentation and team context are also available in the [docs](docs/).


## Deployment

For an in-depth look at how we handle deployments, see [docs/deployment.md](docs/deployment.md).


## ⚖️ License

This projet is licensed under the Apache License V2.0. See the [LICENSE](https://github.com/ApplETS/planifETS-backend/blob/master/LICENSE) file for more info.
