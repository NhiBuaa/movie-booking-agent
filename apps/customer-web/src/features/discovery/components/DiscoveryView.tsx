import React from 'react';
import { HeroBanner } from './HeroBanner';
import { SearchBar } from './SearchBar';
import { QuickBookingBar } from './QuickBookingBar';
import { AgentStrip } from './AgentStrip';
import { MovieGallery } from './MovieGallery';
import { FeaturedCinemas } from './FeaturedCinemas';
import { ExclusiveVouchers } from './ExclusiveVouchers';
import { CommunityReviews } from './CommunityReviews';
import { DiscoveryMotion } from './DiscoveryMotion';
import { DiscoveryStatusBanner } from './DiscoveryStatusBanner';
import { PersonalizationControls } from './PersonalizationControls';
import { mapHomeDiscoveryToViewProps } from '../model/owner-mappers';
import { VOUCHERS_FIXTURE } from '../model/discovery-fixtures';
import type { HomeDiscoveryPageData } from '../../../server/discovery-public.ts';
import panelStyles from '../styles/discovery-panels.module.css';

interface DiscoveryViewProps {
  data: HomeDiscoveryPageData;
}

export const DiscoveryView: React.FC<DiscoveryViewProps> = ({ data }) => {
  const { heroMovie, movies, featuredCinemas, reviews, spotlightMovieSlug, quickOptions } =
    mapHomeDiscoveryToViewProps(data);

  return (
    <DiscoveryMotion>
      <DiscoveryStatusBanner issues={data.issues} />

      {heroMovie ? (
        <HeroBanner movie={heroMovie} />
      ) : (
        <section
          aria-label="Hero Spotlight"
          className={panelStyles.heroFallbackSection}
        >
          <p className={panelStyles.eyebrowDanger}>
            Cinora · Khám phá phim
          </p>
          <h1 className={panelStyles.panelTitle}>
            Hiện chưa thể hiển thị danh mục phim từ nguồn chính
          </h1>
          <p className={panelStyles.bodyCopy}>
            Hệ thống không thay thế dữ liệu mẫu khi dịch vụ Catalog đang gián đoạn hoặc chưa có phim phát hành.
          </p>
        </section>
      )}

      <SearchBar />
      <QuickBookingBar options={quickOptions} />
      <div className={panelStyles.pageContainerCompact}>
        <PersonalizationControls compact />
      </div>
      <AgentStrip />
      <MovieGallery movies={movies} />
      <FeaturedCinemas cinemas={featuredCinemas} />
      <ExclusiveVouchers vouchers={VOUCHERS_FIXTURE} />
      <CommunityReviews
        reviews={reviews}
        spotlightMovieSlug={spotlightMovieSlug}
        communityStatus={
          data.communityStatus === 'NOT_FOUND' ? 'DEGRADED' : data.communityStatus
        }
      />
    </DiscoveryMotion>
  );
};
