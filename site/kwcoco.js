const KWCOCO_SCHEMA = {
  "type": "object",
  "properties": {
    "info": {},
    "licenses": {},
    "categories": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "id": {
            "type": "integer",
            "description": "A unique internal category id"
          },
          "name": {
            "type": "string",
            "pattern": "[^/]+",
            "description": "A unique external category name or identifier"
          },
          "alias": {
            "type": "array",
            "items": {
              "type": "string",
              "pattern": "[^/]+"
            },
            "description": "A list of alternate names that should be resolved to this category"
          },
          "supercategory": {
            "anyOf": [
              {
                "type": "string",
                "pattern": "[^/]+",
                "description": "A coarser category name"
              },
              {
                "type": "null"
              },
              {
                "type": "string",
                "pattern": "^$"
              }
            ]
          },
          "parents": {
            "type": "array",
            "items": {
              "type": "string",
              "pattern": "[^/]+"
            },
            "description": "Used for multiple inheritance"
          },
          "keypoints": {
            "description": "deprecated"
          },
          "skeleton": {
            "description": "deprecated"
          }
        },
        "required": [
          "id",
          "name"
        ],
        "description": "High level information about an annotation category",
        "title": "CATEGORY"
      }
    },
    "keypoint_categories": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "name": {
            "type": "string",
            "pattern": "[^/]+",
            "description": "The name of the keypoint category"
          },
          "id": {
            "type": "integer"
          },
          "supercategory": {
            "anyOf": [
              {
                "type": "string",
                "pattern": "[^/]+"
              },
              {
                "type": "null"
              },
              {
                "type": "string",
                "pattern": "^$"
              }
            ]
          },
          "reflection_id": {
            "anyOf": [
              {
                "type": "integer"
              },
              {
                "type": "null"
              }
            ],
            "description": "The keypoint category this should change to if the image is horizontally flipped"
          }
        },
        "required": [
          "id",
          "name"
        ],
        "description": "High level information about an annotation category",
        "title": "KEYPOINT_CATEGORY"
      }
    },
    "videos": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "id": {
            "type": "integer",
            "description": "An internal video identifier"
          },
          "name": {
            "type": "string",
            "pattern": "[^/]+",
            "description": "A unique name for this video"
          },
          "caption": {
            "type": "string",
            "description": "A video level text caption"
          },
          "resolution": {
            "anyOf": [
              {
                "type": "number"
              },
              {
                "type": "string"
              },
              {
                "type": "null"
              }
            ],
            "description": "a unit representing the size of a pixel in video space"
          }
        },
        "required": [
          "id",
          "name"
        ],
        "description": "High level information about a group of temporally ordered images",
        "title": "VIDEO"
      }
    },
    "tracks": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "id": {
            "type": "integer",
            "description": "A unique internal id for this track"
          },
          "name": {
            "type": "string",
            "pattern": "[^/]+",
            "description": "A unique external name or identifier"
          }
        }
      }
    },
    "images": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "id": {
            "type": "integer",
            "description": "a unique internal image identifier"
          },
          "file_name": {
            "anyOf": [
              {
                "type": "string",
                "description": "A relative or absolute path to the main image file. If this file_name is unspecified, then a name and auxiliary items or assets must be specified. Likewise this should be null if assets are used."
              },
              {
                "type": "null"
              }
            ]
          },
          "name": {
            "anyOf": [
              {
                "type": "string",
                "pattern": "[^/]+",
                "description": "A unique name for the image. If unspecified the file_name should be used as the default value for the name property. Required if assets / auxiliary are specified."
              },
              {
                "type": "null"
              }
            ]
          },
          "width": {
            "type": "integer",
            "description": "The width of the image in image space pixels"
          },
          "height": {
            "type": "integer",
            "description": "The height of the image in image space pixels"
          },
          "video_id": {
            "type": "integer",
            "description": "The video this image belongs to"
          },
          "timestamp": {
            "anyOf": [
              {
                "type": "string",
                "description": "An ISO-8601 timestamp"
              },
              {
                "type": "number",
                "description": "A UNIX timestamp"
              }
            ]
          },
          "frame_index": {
            "type": "integer",
            "description": "Used to temporally order the images in a video"
          },
          "channels": {
            "anyOf": [
              {
                "type": "string",
                "pattern": "[^/]*",
                "description": "A human readable channel name. Must be compatible with kwcoco.ChannelSpec",
                "title": "CHANNEL_SPEC"
              },
              {
                "type": "null"
              }
            ]
          },
          "resolution": {
            "anyOf": [
              {
                "type": "number"
              },
              {
                "type": "string"
              },
              {
                "type": "null"
              }
            ],
            "description": "a unit representing the size of a pixel in image space"
          },
          "auxiliary": {
            "type": "array",
            "items": {
              "type": "object",
              "properties": {
                "file_name": {
                  "type": "string"
                },
                "channels": {
                  "type": "string",
                  "pattern": "[^/]*",
                  "description": "A human readable channel name. Must be compatible with kwcoco.ChannelSpec",
                  "title": "CHANNEL_SPEC"
                },
                "id": {
                  "type": "integer",
                  "description": "The id of the asset (option for now, but will be required in the future when assets are moved to their own table)"
                },
                "image_id": {
                  "type": "integer",
                  "description": "The image id this asset is associated with (option for now, but will be required in the future)"
                },
                "width": {
                  "type": "integer",
                  "description": "The width in asset-space pixels"
                },
                "height": {
                  "type": "integer",
                  "description": "The height in asset-space pixels"
                }
              },
              "required": [
                "file_name"
              ],
              "description": "Information about a single file belonging to an image",
              "title": "ASSET"
            },
            "description": "This will be deprecated for assets in the future"
          },
          "assets": {
            "type": "array",
            "items": {
              "type": "object",
              "properties": {
                "file_name": {
                  "type": "string"
                },
                "channels": {
                  "type": "string",
                  "pattern": "[^/]*",
                  "description": "A human readable channel name. Must be compatible with kwcoco.ChannelSpec",
                  "title": "CHANNEL_SPEC"
                },
                "id": {
                  "type": "integer",
                  "description": "The id of the asset (option for now, but will be required in the future when assets are moved to their own table)"
                },
                "image_id": {
                  "type": "integer",
                  "description": "The image id this asset is associated with (option for now, but will be required in the future)"
                },
                "width": {
                  "type": "integer",
                  "description": "The width in asset-space pixels"
                },
                "height": {
                  "type": "integer",
                  "description": "The height in asset-space pixels"
                }
              },
              "required": [
                "file_name"
              ],
              "description": "Information about a single file belonging to an image",
              "title": "ASSET"
            },
            "description": "A list of assets belonging to this image, used when image channels are split across multiple files"
          }
        },
        "anyOf": [
          {
            "required": [
              "id",
              "file_name"
            ]
          },
          {
            "required": [
              "id",
              "name",
              "auxiliary"
            ]
          },
          {
            "required": [
              "id",
              "name",
              "assets"
            ]
          }
        ],
        "description": "High level information about a image file or a collection of image files corresponding to a single point in (or small interval of) time",
        "title": "IMAGE"
      }
    },
    "annotations": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "id": {
            "type": "integer",
            "description": "A unique internal id for this annotation"
          },
          "image_id": {
            "type": "integer",
            "description": "The image id this annotation belongs to"
          },
          "bbox": {
            "type": "array",
            "items": {
              "type": "number"
            },
            "description": "[top-left x, top-left-y, width, height] in image-space pixels",
            "title": "BBOX",
            "minItems": 4,
            "maxItems": 4
          },
          "category_id": {
            "type": "integer",
            "description": "The category id of this annotation"
          },
          "track_id": {
            "anyOf": [
              {
                "type": "integer"
              },
              {
                "type": "string"
              }
            ],
            "description": "An identifier used to group annotations belonging to the same object over multiple frames in a video"
          },
          "segmentation": {
            "anyOf": [
              {
                "anyOf": [
                  {
                    "type": "object",
                    "properties": {
                      "exterior": {
                        "type": "array",
                        "items": {
                          "type": "array",
                          "items": {
                            "type": "number"
                          },
                          "minItems": 2,
                          "maxItems": 2
                        },
                        "description": "counter-clockwise xy exterior points"
                      },
                      "interiors": {
                        "type": "array",
                        "items": {
                          "type": "array",
                          "items": {
                            "type": "array",
                            "items": {
                              "type": "number"
                            },
                            "minItems": 2,
                            "maxItems": 2
                          },
                          "description": "clockwise xy hole"
                        }
                      }
                    },
                    "title": "KWCOCO_POLYGON",
                    "description": "A new-style polygon format that supports holes"
                  },
                  {
                    "type": "array",
                    "items": {
                      "type": "object",
                      "properties": {
                        "exterior": {
                          "type": "array",
                          "items": {
                            "type": "array",
                            "items": {
                              "type": "number"
                            },
                            "minItems": 2,
                            "maxItems": 2
                          },
                          "description": "counter-clockwise xy exterior points"
                        },
                        "interiors": {
                          "type": "array",
                          "items": {
                            "type": "array",
                            "items": {
                              "type": "array",
                              "items": {
                                "type": "number"
                              },
                              "minItems": 2,
                              "maxItems": 2
                            },
                            "description": "clockwise xy hole"
                          }
                        }
                      },
                      "title": "KWCOCO_POLYGON",
                      "description": "A new-style polygon format that supports holes"
                    }
                  },
                  {
                    "type": "array",
                    "items": {
                      "type": "number"
                    },
                    "description": "an old-style polygon [x1,y1,v1,...,xk,yk,vk]",
                    "title": "MSCOCO_POLYGON"
                  },
                  {
                    "type": "array",
                    "items": {
                      "type": "array",
                      "items": {
                        "type": "number"
                      },
                      "description": "an old-style polygon [x1,y1,v1,...,xk,yk,vk]",
                      "title": "MSCOCO_POLYGON"
                    }
                  }
                ]
              },
              {
                "type": "string",
                "description": "A run-length-encoding mask format read by pycocotools"
              }
            ],
            "description": "A polygon or mask specifying the pixels in this annotation in image-space"
          },
          "keypoints": {
            "anyOf": [
              {
                "type": "array",
                "items": {
                  "type": "number"
                },
                "description": "An old-style set of keypoints (x1,y1,v1,...,xk,yk,vk)",
                "title": "MSCOCO_KEYPOINTS"
              },
              {
                "type": "array",
                "items": {
                  "type": "object",
                  "properties": {
                    "xy": {
                      "type": "array",
                      "items": {
                        "type": "number"
                      },
                      "description": "<x1, y1> in pixels",
                      "minItems": 2,
                      "maxItems": 2
                    },
                    "visible": {
                      "type": "integer",
                      "description": "choice(0, 1, 2)"
                    },
                    "keypoint_category_id": {
                      "type": "integer"
                    },
                    "keypoint_category": {
                      "type": "string",
                      "description": "only to be used as a hint"
                    }
                  },
                  "title": "KWCOCO_KEYPOINT",
                  "description": "A new-style point"
                }
              }
            ],
            "description": "A set of categorized points belonging to this annotation in image space"
          },
          "prob": {
            "type": "array",
            "items": {
              "type": "number"
            },
            "description": "This needs to be in the same order as categories. The probability order currently needs to be known a-priori, typically in *order* of the classes, but its hard to always keep that consistent. This SPEC is subject to change in the future."
          },
          "score": {
            "type": "number",
            "description": "Typically assigned to predicted annotations"
          },
          "weight": {
            "type": "number",
            "description": "Typically given to truth annotations to indicate quality."
          },
          "iscrowd": {
            "anyOf": [
              {
                "type": "integer"
              },
              {
                "type": "boolean"
              }
            ],
            "description": "A legacy mscoco field used to indicate if an annotation contains multiple objects"
          },
          "caption": {
            "type": "string",
            "description": "An annotation-level text caption"
          },
          "role": {
            "anyOf": [
              {
                "type": "string"
              },
              {
                "type": "null"
              }
            ],
            "description": "A optional application specific key used to differentiate between annotations used for different purposes: e.g. truth / prediction / confusion."
          }
        },
        "required": [
          "id",
          "image_id"
        ],
        "description": "Metadata about some semantic attribute of an image.",
        "title": "ANNOTATION"
      }
    }
  },
  "required": [],
  "description": "The formal kwcoco schema",
  "title": "KWCOCO_SCHEMA"
};

 * KwCocoDataset
 * A utility class to load, index, and query KWCOCO-format annotation data.
 * Optimized for viewer applications requiring fast O(1) lookups for frames and annotations.
 */
export class KwCocoDataset {
    /**
     * Validates the loaded dataset against the built-in KWCOCO JSON schema.
     * Dynamically imports Ajv from a CDN to perform the validation without bloating the initial load.
     * 
     * @returns {Promise<{valid: boolean, errors: Array}>} An object containing the validation result and any errors.
     */
    async validate() {
        try {
            // Dynamically import Ajv so it doesn't block standard synchronous usage of the rest of the module
            const { default: Ajv } = await import('https://cdn.jsdelivr.net/npm/ajv@8.12.0/+esm');
            
            // Initialize Ajv. strict: false is used because the KWCOCO schema uses some loose typing definitions
            const ajv = new Ajv({ strict: false, allErrors: true });
            const validateFn = ajv.compile(KWCOCO_SCHEMA);
            
            const valid = validateFn(this.data);
            
            if (!valid) {
                console.warn("KWCOCO Validation Errors found:", validateFn.errors);
            }
            
            return {
                valid: valid,
                errors: validateFn.errors || []
            };
        } catch (err) {
            console.error("Failed to run schema validation:", err);
            return { valid: false, errors: [{ message: err.message, error: err }] };
        }
    }

    /**
     * Builds Map-based indices for fast O(1) relational lookups.
     * @private
     */
    _buildIndices() {
        // Basic ID Lookups
        this.imagesById = new Map();
        this.videosById = new Map();
        this.categoriesById = new Map();
        this.annotationsById = new Map();
        this.tracksById = new Map();
        this.keypointCategoriesById = new Map();

        // Relational Lookups
        this.annotationsByImageId = new Map();
        this.imagesByVideoId = new Map();
        this.annotationsByTrackId = new Map();

        // 1. Index Videos
        this.data.videos.forEach(video => {
            this.videosById.set(video.id, video);
            this.imagesByVideoId.set(video.id, []); // Initialize empty array for images
        });

        // 2. Index Categories
        this.data.categories.forEach(cat => {
            this.categoriesById.set(cat.id, cat);
        });

        this.data.keypoint_categories.forEach(kpCat => {
            this.keypointCategoriesById.set(kpCat.id, kpCat);
        });

        // 3. Index Tracks
        this.data.tracks.forEach(track => {
            this.tracksById.set(track.id, track);
            this.annotationsByTrackId.set(track.id, []);
        });

        // 4. Index Images
        this.data.images.forEach(image => {
            this.imagesById.set(image.id, image);
            this.annotationsByImageId.set(image.id, []); // Initialize empty array for annotations
            
            if (image.video_id !== undefined && image.video_id !== null) {
                if (!this.imagesByVideoId.has(image.video_id)) {
                    this.imagesByVideoId.set(image.video_id, []);
                }
                this.imagesByVideoId.get(image.video_id).push(image);
            }
        });

        // Sort images within videos by frame_index, fallback to timestamp or id
        this.imagesByVideoId.forEach((images, videoId) => {
            images.sort((a, b) => {
                if (a.frame_index !== undefined && b.frame_index !== undefined) return a.frame_index - b.frame_index;
                if (a.timestamp !== undefined && b.timestamp !== undefined) return a.timestamp - b.timestamp;
                return a.id - b.id;
            });
        });

        // 5. Index Annotations
        this.data.annotations.forEach(ann => {
            this.annotationsById.set(ann.id, ann);
            
            if (ann.image_id !== undefined && ann.image_id !== null) {
                if (!this.annotationsByImageId.has(ann.image_id)) {
                    this.annotationsByImageId.set(ann.image_id, []);
                }
                this.annotationsByImageId.get(ann.image_id).push(ann);
            }

            if (ann.track_id !== undefined && ann.track_id !== null) {
                if (!this.annotationsByTrackId.has(ann.track_id)) {
                    this.annotationsByTrackId.set(ann.track_id, []);
                }
                this.annotationsByTrackId.get(ann.track_id).push(ann);
            }
        });
    }

    // --- Core Getters ---

    getImage(imageId) { return this.imagesById.get(imageId) || null; }
    getVideo(videoId) { return this.videosById.get(videoId) || null; }
    getCategory(categoryId) { return this.categoriesById.get(categoryId) || null; }
    getAnnotation(annotationId) { return this.annotationsById.get(annotationId) || null; }
    getTrack(trackId) { return this.tracksById.get(trackId) || null; }

    // --- Relational Getters ---

    /**
     * Get all annotations for a specific image.
     */
    getImageAnnotations(imageId) {
        return this.annotationsByImageId.get(imageId) || [];
    }

    /**
     * Get all images belonging to a video, temporally sorted.
     */
    getVideoImages(videoId) {
        return this.imagesByVideoId.get(videoId) || [];
    }

    /**
     * Get all annotations belonging to a specific track.
     */
    getTrackAnnotations(trackId) {
        return this.annotationsByTrackId.get(trackId) || [];
    }

    // --- Geometry & Data Normalizers (For Viewer Canvas) ---

    /**
     * Resolves the primary image URL/path. Handles the 'file_name' vs 'assets' schema variants.
     */
    resolveImageUrl(image) {
        if (!image) return null;
        if (image.file_name) return image.file_name;
        if (image.assets && image.assets.length > 0) return image.assets[0].file_name;
        if (image.auxiliary && image.auxiliary.length > 0) return image.auxiliary[0].file_name;
        return null;
    }

    /**
     * Converts a KWCOCO bbox array [x, y, w, h] into an easy-to-use object.
     */
    parseBbox(bbox) {
        if (!bbox || bbox.length !== 4) return null;
        return {
            x: bbox[0],
            y: bbox[1],
            width: bbox[2],
            height: bbox[3],
            right: bbox[0] + bbox[2],
            bottom: bbox[1] + bbox[3]
        };
    }

    /**
     * Normalizes complex segmentation formats into standard point arrays for canvas context.beginPath().
     * Handles MSCOCO standard [x1,y1,x2,y2...] and KWCOCO {exterior: [], interiors: []}
     * @returns {Array} Array of polygons, where each polygon is { exterior: [{x,y}...], interiors: [[{x,y}...]] }
     */
    parseSegmentation(segmentation) {
        if (!segmentation) return [];
        
        // RLE formatting check (usually an object with 'counts' and 'size', or a string)
        if (typeof segmentation === 'string' || !Array.isArray(segmentation) && segmentation.counts) {
            console.warn("RLE Mask format encountered. Returning raw format.");
            return { type: 'rle', data: segmentation };
        }

        const polygons = [];

        // It's an array. Check if it's MSCOCO old-style (array of numbers) or KWCOCO new-style
        segmentation.forEach(poly => {
            // Case 1: MSCOCO Array of numbers [x1, y1, x2, y2, ...]
            if (Array.isArray(poly) && poly.length > 0 && typeof poly[0] === 'number') {
                const exterior = [];
                for (let i = 0; i < poly.length; i += 2) {
                    exterior.push({ x: poly[i], y: poly[i + 1] });
                }
                polygons.push({ exterior, interiors: [] });
            } 
            // Case 2: KWCOCO New style Object { exterior: [...], interiors: [...] }
            else if (poly && poly.exterior) {
                // exterior is an array of [x, y]
                const exterior = poly.exterior.map(pt => ({ x: pt[0], y: pt[1] }));
                const interiors = (poly.interiors || []).map(hole => 
                    hole.map(pt => ({ x: pt[0], y: pt[1] }))
                );
                polygons.push({ exterior, interiors });
            }
        });

        return polygons;
    }

    /**
     * Normalizes keypoints into a unified format for rendering.
     * Handles MSCOCO (x1, y1, v1, x2, y2, v2...) and KWCOCO [{xy: [x,y], visible: v, keypoint_category_id: id}]
     * @returns {Array} Array of { x, y, visible, categoryId, categoryName }
     */
    parseKeypoints(keypoints) {
        if (!keypoints) return [];
        const normalized = [];

        // Check if MSCOCO format (flat array of numbers)
        if (Array.isArray(keypoints) && typeof keypoints[0] === 'number') {
            for (let i = 0; i < keypoints.length; i += 3) {
                normalized.push({
                    x: keypoints[i],
                    y: keypoints[i + 1],
                    visible: keypoints[i + 2], // 0: unannotated, 1: occluded/hidden, 2: visible
                    categoryId: null,
                    categoryName: null
                });
            }
        } 
        // Check if KWCOCO format (array of objects)
        else if (Array.isArray(keypoints) && typeof keypoints[0] === 'object') {
            keypoints.forEach(kp => {
                normalized.push({
                    x: kp.xy ? kp.xy[0] : 0,
                    y: kp.xy ? kp.xy[1] : 0,
                    visible: kp.visible !== undefined ? kp.visible : 2,
                    categoryId: kp.keypoint_category_id,
                    categoryName: kp.keypoint_category || 
                                 (kp.keypoint_category_id ? this.keypointCategoriesById.get(kp.keypoint_category_id)?.name : null)
                });
            });
        }

        return normalized;
    }
}
